import { AppWindow, Maximize2, MessageSquare, RotateCw } from "lucide-react";
import type { ReactElement } from "react";
import type { LightAppStatus } from "@shared/lightApps";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

const DOT_CLASS: Readonly<Record<LightAppStatus, string>> = {
  running: "bg-emerald-500",
  starting: "bg-amber-400 animate-pulse",
  stopped: "bg-neutral-400 dark:bg-neutral-500",
  error: "bg-destructive",
};

const STATUS_LABEL: Readonly<Record<LightAppStatus, string>> = {
  running: "运行中",
  starting: "启动中",
  stopped: "未启动",
  error: "异常",
};

export interface LightAppInlineCardProps {
  readonly appId: string;
  readonly fallbackLabel?: string;
  readonly canonicalRef: string;
  readonly className?: string;
}

/**
 * Compact inline action card rendered for `{{app:<id>}}` citations inside chat messages.
 * Reflects live status from `lightAppsSlice` and offers one-click fullscreen, in-thread, or restart.
 */
export function LightAppInlineCard({
  appId,
  fallbackLabel,
  canonicalRef,
  className,
}: LightAppInlineCardProps): ReactElement {
  const app = useAppStore((s) => s.lightApps.find((item) => item.id === appId));
  const busyId = useAppStore((s) => s.lightAppBusyId);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const openFullscreen = useAppStore((s) => s.openLightAppFullscreen);
  const openInThread = useAppStore((s) => s.openLightAppInThread);
  const restart = useAppStore((s) => s.restartLightApp);
  const view = useAppStore((s) => s.resourceViews[canonicalRef]);

  const busy = busyId === appId;
  const label = app?.name ?? view?.label ?? fallbackLabel ?? appId;
  const missing = !app && Boolean(view?.missing);
  const status: LightAppStatus = app?.status ?? "stopped";

  return (
    <span
      data-resource-ref={canonicalRef}
      className={cn(
        "my-0.5 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface-recessed/80 px-2 py-1 align-middle text-xs text-foreground",
        className,
      )}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", missing ? "bg-muted-foreground/40" : DOT_CLASS[status])} />
      {app?.icon ? (
        <span className="text-xs leading-none">{app.icon}</span>
      ) : (
        <AppWindow className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="max-w-[180px] truncate font-medium" title={app?.description || label}>
        {label}
      </span>
      <span className="text-[11px] text-muted-foreground">{missing ? "不存在" : STATUS_LABEL[status]}</span>
      {!missing && (
        <span className="ml-0.5 inline-flex items-center gap-0.5 border-l border-border pl-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            title="全宽打开轻应用"
            className="h-5 gap-1 px-1.5 text-[11px]"
            onClick={() => void openFullscreen(appId)}
          >
            <Maximize2 className="size-3" />
            全宽
          </Button>
          {activeThreadId && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              title="在当前会话右侧工作台打开"
              className="h-5 gap-1 px-1.5 text-[11px]"
              onClick={() => void openInThread(appId)}
            >
              <MessageSquare className="size-3" />
              右侧
            </Button>
          )}
          {(status === "running" || status === "error") && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              title="重启轻应用"
              className="h-5 px-1 text-[11px]"
              onClick={() => void restart(appId)}
            >
              <RotateCw className={cn("size-3", busy && "animate-spin")} />
            </Button>
          )}
        </span>
      )}
    </span>
  );
}
