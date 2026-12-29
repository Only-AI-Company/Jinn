import { AppWindow, FolderOpen, MessageSquare, Pin, PinOff, Play, RefreshCw, RotateCw, Square, Sparkles, Terminal, Trash2, Wrench } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { LightAppStatus, LightAppView } from "@shared/lightApps";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";
import { LightAppStage } from "./LightAppStage";

const DOT_CLASS: Readonly<Record<LightAppStatus, string>> = {
  running: "bg-emerald-500",
  starting: "bg-amber-400 animate-pulse",
  stopped: "bg-neutral-500 dark:bg-neutral-400",
  error: "bg-destructive",
};

const STATUS_LABELS: Readonly<Record<LightAppStatus, string>> = {
  stopped: "已停止",
  starting: "启动中",
  running: "运行中",
  error: "出错",
};

const STATUS_VARIANTS: Readonly<Record<LightAppStatus, "neutral" | "warning" | "success" | "danger">> = {
  stopped: "neutral",
  starting: "warning",
  running: "success",
  error: "danger",
};

const KIND_LABELS: Readonly<Record<LightAppView["kind"], string>> = {
  static: "静态页面",
  service: "本地服务",
};

function newAppPrompt(agentName: string): string {
  return [
    `请帮我新建一个轻应用（${agentName} 可以直接在 ~/.jinn/apps/ 下创建目录）。`,
    "1. 目录名用 id：小写字母、数字和连字符，例如 weather-board。",
    "2. 写 app.json：schemaVersion 为 1，包含 id、name、description、kind（static 或 service）。",
    "3. 静态应用写 index.html；服务型应用写监听 127.0.0.1 的服务，端口取环境变量 PORT，并提供 /health。",
    "4. 应用自己需要的数据放在它的 data/ 目录里。",
    "完成后告诉我应用 id，我在「轻应用」页启动它。",
  ].join("\n");
}

function editAppPrompt(app: LightAppView): string {
  return [
    `请修改轻应用「${app.name}」（目录：${app.dirPath}）。`,
    "先读 app.json 和现有文件，再直接改；保持它可启动：静态应用保留入口文件，服务型应用仍然监听 127.0.0.1 并提供 /health。",
    "完成后说明改了什么，以及是否需要我重新启动它。",
  ].join("\n");
}

export function AppsPage(): ReactElement {
  const agentName = useAgentName();
  const createNewThread = useAppStore((s) => s.createNewThread);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const apps = useAppStore((s) => s.lightApps);
  const loading = useAppStore((s) => s.lightAppsLoading);
  const error = useAppStore((s) => s.lightAppsError);
  const busy = useAppStore((s) => s.lightAppBusyId);
  const activeLightAppId = useAppStore((s) => s.activeLightAppId);
  const pinnedLightAppIds = useAppStore((s) => s.pinnedLightAppIds);
  const refreshLightApps = useAppStore((s) => s.refreshLightApps);
  const togglePinLightApp = useAppStore((s) => s.togglePinLightApp);
  const openLightAppFullscreen = useAppStore((s) => s.openLightAppFullscreen);
  const openLightAppInThread = useAppStore((s) => s.openLightAppInThread);
  const stopLightApp = useAppStore((s) => s.stopLightApp);
  const restartLightApp = useAppStore((s) => s.restartLightApp);
  const setLightAppAutoStart = useAppStore((s) => s.setLightAppAutoStart);
  const uninstallLightApp = useAppStore((s) => s.uninstallLightApp);

  const [openLogsId, setOpenLogsId] = useState<string | null>(null);
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);
  const [logs, setLogs] = useState<readonly string[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);

  useEffect(() => {
    void refreshLightApps(apps.length > 0);
  }, [refreshLightApps]);

  const activeApp = activeLightAppId ? apps.find((item) => item.id === activeLightAppId) ?? null : null;
  if (activeApp && activeApp.status === "running" && activeApp.url) {
    return <LightAppStage app={activeApp} />;
  }

  const openDir = async (id?: string): Promise<void> => {
    try {
      const api = getJinnApi()!;
      if (id) await api.apps.openAppDir(id);
      else await api.apps.openAppsDir();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const loadLogs = async (id: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setLogsLoading(true);
    try {
      setLogs(await api.apps.getLogs(id));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLogsLoading(false);
    }
  };

  const toggleLogs = async (id: string): Promise<void> => {
    if (openLogsId === id) {
      setOpenLogsId(null);
      setLogs([]);
      return;
    }
    setOpenLogsId(id);
    await loadLogs(id);
  };

  return (
    <PageShell>
      <PageHeader
        title="轻应用"
        description="管理本地小页面与轻服务，可固定到顶栏一键进入。"
        actions={
          <>
            <Button size="sm" variant="surface" shape="pill" onClick={() => void openDir()}>
              <FolderOpen className="size-3.5 text-muted-foreground" />
              打开应用目录
            </Button>
            <Button
              size="sm"
              shape="pill"
              onClick={() => void createNewThread({ partnerId: "boss", title: "新建轻应用", seedDraft: newAppPrompt(agentName) })}
            >
              <Sparkles className="size-3.5" />
              让 {agentName} 新建轻应用
            </Button>
          </>
        }
      />

      {error && (
        <ErrorBanner
          whatHappened={`轻应用列表没有读出来：${error}`}
          whatToDo="检查应用目录是否存在、可读，然后重试。"
          whatIsSafe="已有的应用和正在运行的本地服务都没有被改动。"
          onRetry={() => void refreshLightApps(false)}
        />
      )}

      {loading ? (
        <div className="rounded-2xl bg-surface-recessed/65 py-12 text-center text-[13px] text-muted-foreground">
          正在读取应用目录…
        </div>
      ) : apps.length === 0 && !error ? (
        <div className="flex flex-col items-center gap-2.5 rounded-2xl bg-surface-recessed/65 px-6 py-12 text-center">
          <AppWindow className="size-6 text-muted-foreground opacity-40" />
          <div className="text-[13px] font-medium text-foreground">还没有轻应用</div>
          <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
            应用目录里每个带 app.json 的子目录就是一个轻应用。可以让 {agentName} 从零建一个，也可以放入自制页面或本地服务。
          </p>
          <div className="mt-1 flex flex-wrap justify-center gap-2">
            <Button
              size="sm"
              className="h-8 rounded-full px-3.5 text-xs"
              onClick={() => void createNewThread({ partnerId: "boss", title: "新建轻应用", seedDraft: newAppPrompt(agentName) })}
            >
              <Sparkles className="size-3.5" />
              让 {agentName} 新建轻应用
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-8 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background"
              onClick={() => void openDir()}
            >
              <FolderOpen className="size-3.5 text-muted-foreground" />
              打开应用目录
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {apps.map((app) => {
            const working = busy === app.id;
            const running = app.status === "running";
            const pinned = pinnedLightAppIds.includes(app.id);
            return (
              <article key={app.id} data-light-app-id={app.id} className="flex flex-col gap-3 rounded-2xl bg-surface-recessed/70 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-background/90 text-muted-foreground shadow-2xs">
                      {app.icon ? <span className="text-base leading-none">{app.icon}</span> : <AppWindow className="size-4" />}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-semibold tracking-tight">{app.name}</div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">{app.id}</div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Badge variant={STATUS_VARIANTS[app.status]} className="gap-1.5">
                      <span className={cn("size-1.5 rounded-full", DOT_CLASS[app.status])} />
                      {STATUS_LABELS[app.status]}
                    </Badge>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className={cn(
                        "rounded-full",
                        pinned
                          ? "bg-background text-foreground shadow-2xs hover:bg-background"
                          : "text-muted-foreground hover:bg-background/80 hover:text-foreground",
                      )}
                      aria-label={pinned ? `取消固定 ${app.name}` : `固定 ${app.name} 到顶部栏`}
                      title={pinned ? "取消固定到顶部栏" : "固定到顶部栏"}
                      onClick={() => togglePinLightApp(app.id)}
                    >
                      {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                    </Button>
                  </div>
                </div>

                <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{app.description || "没有说明。"}</p>

                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="rounded-full bg-background/80 px-2 py-0.5 font-medium text-foreground/75">{KIND_LABELS[app.kind]}</span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5" title="下次 Jinn 启动时自动运行；默认打开时启动">
                    <input type="checkbox" className="accent-foreground" checked={app.autoStart === true} disabled={working || !app.manifestValid}
                      onChange={event => void setLightAppAutoStart(app.id, event.target.checked)} />
                    随 Jinn 启动
                  </label>
                  {app.url && <span className="truncate font-mono">{app.url}</span>}
                </div>

                {app.errorMessage && (
                  <div className="rounded-xl bg-destructive/10 p-2.5 text-[12px] text-destructive">
                    {app.errorMessage}
                  </div>
                )}

                <div className="mt-auto flex flex-wrap items-center gap-1 pt-1">
                  <Button size="xs" className="h-7 rounded-full px-3 text-xs" onClick={() => void openLightAppFullscreen(app.id)} disabled={working || !app.manifestValid}>
                    <Play className="size-3" />
                    {running ? "打开" : "启动"}
                  </Button>
                  {activeThreadId && (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="h-7 rounded-full bg-background/85 px-2.5 text-xs text-foreground/85 hover:bg-background hover:text-foreground"
                      onClick={() => void openLightAppInThread(app.id)}
                      disabled={working || !app.manifestValid}
                    >
                      <MessageSquare className="size-3" />
                      在当前会话打开
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    onClick={() => void stopLightApp(app.id)}
                    disabled={working || app.status === "stopped"}
                  >
                    <Square className="size-3" />
                    停止
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    onClick={() => void restartLightApp(app.id)}
                    disabled={working || !app.manifestValid}
                  >
                    <RotateCw className="size-3" />
                    重启
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    onClick={() =>
                      void createNewThread({ partnerId: "boss", workspacePath: app.dirPath, title: `修改轻应用：${app.name}`, seedDraft: editAppPrompt(app) })
                    }
                  >
                    <Wrench className="size-3" />
                    让 {agentName} 修改
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    onClick={() => void toggleLogs(app.id)}
                    disabled={working}
                  >
                    <Terminal className="size-3" />
                    {openLogsId === app.id ? "收起日志" : "日志"}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
                    onClick={() => void openDir(app.id)}
                    disabled={working}
                  >
                    <FolderOpen className="size-3" />
                    目录
                  </Button>
                  {confirmUninstallId === app.id ? (
                    <span className="inline-flex items-center gap-1">
                      <Button
                        size="xs"
                        variant="destructive"
                        aria-label={`确认卸载轻应用 ${app.name}`}
                        className="h-7 rounded-full px-2.5 text-xs"
                        disabled={working}
                        onClick={async () => {
                          const removed = await uninstallLightApp(app.id);
                          if (removed) {
                            setConfirmUninstallId(null);
                            if (openLogsId === app.id) {
                              setOpenLogsId(null);
                              setLogs([]);
                            }
                          }
                        }}
                      >
                        确认卸载
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
                        disabled={working}
                        onClick={() => setConfirmUninstallId(null)}
                      >
                        取消
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={`卸载轻应用 ${app.name}`}
                      className="h-7 rounded-full px-2 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => setConfirmUninstallId(app.id)}
                      disabled={working}
                    >
                      <Trash2 className="size-3" />
                      卸载
                    </Button>
                  )}
                  {working && <RefreshCw className="size-3 animate-spin text-muted-foreground" />}
                </div>

                {openLogsId === app.id && (
                  <div className="rounded-xl bg-background/85 p-3">
                    <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>最近日志（最多 80 行）</span>
                      <Button size="xs" variant="ghost" className="rounded-full" disabled={logsLoading} onClick={() => void loadLogs(app.id)}>
                        <RefreshCw className={logsLoading ? "size-3 animate-spin" : "size-3"} />
                        刷新
                      </Button>
                    </div>
                    {logs.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">暂无运行日志。</p>
                    ) : (
                      <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-foreground">
                        {logs.join("\n")}
                      </pre>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </PageShell>
  );
}
