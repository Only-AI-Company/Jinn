import { AppWindow, MessageSquare, PinOff, Play, RotateCw, Square, Wrench } from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import type { LightAppStatus, LightAppView } from "@shared/lightApps";
import { cn } from "@/lib/cn";
import { useAgentName } from "@/lib/useAgentName";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

interface ContextMenuState {
  readonly app: LightAppView;
  readonly x: number;
  readonly y: number;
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
 * Chrome-style pinned light-app strip living in the 38px macOS titlebar.
 * Left-click opens the full-width app stage (or toggles back when already active);
 * right-click opens a guarded context menu for thread-side opening, lifecycle, and unpinning.
 */
export function PinnedAppsBar(): ReactElement | null {
  const agentName = useAgentName();
  const page = useAppStore((s) => s.page);
  const setPage = useAppStore((s) => s.setPage);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const lightApps = useAppStore((s) => s.lightApps);
  const pinnedLightAppIds = useAppStore((s) => s.pinnedLightAppIds);
  const activeLightAppId = useAppStore((s) => s.activeLightAppId);
  const pageBeforeLightApp = useAppStore((s) => s.pageBeforeLightApp);
  const lightAppBusyId = useAppStore((s) => s.lightAppBusyId);
  const openLightAppFullscreen = useAppStore((s) => s.openLightAppFullscreen);
  const openLightAppInThread = useAppStore((s) => s.openLightAppInThread);
  const stopLightApp = useAppStore((s) => s.stopLightApp);
  const restartLightApp = useAppStore((s) => s.restartLightApp);
  const togglePinLightApp = useAppStore((s) => s.togglePinLightApp);
  const setActiveLightAppId = useAppStore((s) => s.setActiveLightAppId);
  const createNewThread = useAppStore((s) => s.createNewThread);

  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  useOverlayGuard(menu !== null);

  useEffect(() => {
    if (!menu) return;
    const close = (): void => setMenu(null);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const pinnedApps = pinnedLightAppIds
    .map((id) => lightApps.find((app) => app.id === id))
    .filter((app): app is LightAppView => Boolean(app));

  if (pinnedApps.length === 0) return null;

  const handleClick = (app: LightAppView): void => {
    if (page === "apps" && activeLightAppId === app.id) {
      setActiveLightAppId(null);
      setPage(pageBeforeLightApp ?? "chat");
      return;
    }
    void openLightAppFullscreen(app.id);
  };

  return (
    <>
      <div
        className="mx-2 flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto no-scrollbar"
        aria-label="固定轻应用"
      >
        {pinnedApps.map((app) => {
          const isActive = page === "apps" && activeLightAppId === app.id;
          const working = lightAppBusyId === app.id;
          return (
            <button
              key={app.id}
              type="button"
              disabled={working}
              style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
              title={`${app.name}（${app.status === "running" ? "运行中" : app.status === "stopped" ? "已停止" : app.status}）· 左键进入，右键更多操作`}
              onClick={() => handleClick(app)}
              onContextMenu={(event) => {
                event.preventDefault();
                const clampedX = Math.min(event.clientX, window.innerWidth - 208);
                const clampedY = Math.min(event.clientY, window.innerHeight - 220);
                setMenu({ app, x: Math.max(8, clampedX), y: Math.max(40, clampedY) });
              }}
              className={cn(
                "group flex h-6.5 max-w-[220px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] transition-colors",
                isActive
                  ? "border-border/80 bg-background font-medium text-foreground shadow-2xs"
                  : "border-transparent bg-black/[0.03] text-muted-foreground hover:border-border/60 hover:bg-background/80 hover:text-foreground dark:bg-white/[0.05] dark:hover:bg-white/[0.09]",
              )}
            >
              <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[app.status])} />
              {app.icon ? (
                <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-black/[0.05] text-[10px] font-semibold leading-none text-foreground/80 dark:bg-white/[0.08]">
                  {app.icon}
                </span>
              ) : (
                <AppWindow className="size-3 shrink-0" />
              )}
              <span className="truncate">{app.name}</span>
            </button>
          );
        })}
      </div>

      {menu && (
        <div
          role="menu"
          style={{ left: menu.x, top: menu.y, WebkitAppRegion: "no-drag" } as CSSProperties}
          onMouseDown={(event) => event.stopPropagation()}
          className="fixed z-[200] w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {activeThreadId && (
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
              onClick={() => {
                const targetId = menu.app.id;
                setMenu(null);
                void openLightAppInThread(targetId);
              }}
            >
              <MessageSquare className="size-3.5 text-muted-foreground" />
              在当前会话打开
            </button>
          )}
          {menu.app.status === "running" ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                onClick={() => {
                  const targetId = menu.app.id;
                  setMenu(null);
                  void restartLightApp(targetId);
                }}
              >
                <RotateCw className="size-3.5 text-muted-foreground" />
                重启应用
              </button>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                onClick={() => {
                  const targetId = menu.app.id;
                  setMenu(null);
                  void stopLightApp(targetId);
                }}
              >
                <Square className="size-3.5 text-muted-foreground" />
                停止应用
              </button>
            </>
          ) : (
            <button
              type="button"
              role="menuitem"
              disabled={!menu.app.manifestValid}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50"
              onClick={() => {
                const targetId = menu.app.id;
                setMenu(null);
                void openLightAppFullscreen(targetId);
              }}
            >
              <Play className="size-3.5 text-muted-foreground" />
              启动并打开
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            onClick={() => {
              const target = menu.app;
              setMenu(null);
              void createNewThread({
                partnerId: "boss",
                workspacePath: target.dirPath,
                title: `修改轻应用：${target.name}`,
                seedDraft: editAppPrompt(target),
              });
            }}
          >
            <Wrench className="size-3.5 text-muted-foreground" />
            让 {agentName} 修改
          </button>
          <div className="my-1 h-px bg-border" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => {
              const targetId = menu.app.id;
              setMenu(null);
              togglePinLightApp(targetId);
            }}
          >
            <PinOff className="size-3.5" />
            取消固定
          </button>
        </div>
      )}
    </>
  );
}
