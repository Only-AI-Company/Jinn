import { AlertTriangle, Globe, Hand, Loader2, LogIn, Play, RotateCcw, ShieldAlert } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserRuntimeState, BrowserTabSnapshot } from "@shared/ipc";
import { SENSITIVE_SITE_LABEL, sensitiveSiteKindOf } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { useAgentName } from "@/lib/useAgentName";
import { ChromePagePreview } from "./ChromePagePreview";

export interface ChromeRuntimePaneProps {
  readonly profileId: string;
  readonly profileName: string;
  readonly snapshot: BrowserTabSnapshot | undefined;
  readonly runtimeState: BrowserRuntimeState;
  readonly error: string | null;
  readonly loading?: boolean;
  readonly inlineControl?: boolean;
  readonly inlineControlPending?: boolean;
  readonly suspended?: boolean;
}

/**
 * The right-hand pane while the browser runs on real Chrome profiles. There is no native
 * WebContentsView here: agent work runs headless (invisible, no focus), and the only visible
 * window is the identity's dedicated Chrome login/transfer window the person explicitly opens.
 */
export function ChromeRuntimePane({
  profileId,
  profileName,
  snapshot,
  runtimeState,
  error,
  loading = false,
  inlineControl = false,
  inlineControlPending = false,
  suspended = false,
}: ChromeRuntimePaneProps): ReactElement {
  const agentName = useAgentName();
  const [busy, setBusy] = useState(false);
  const watchKind = sensitiveSiteKindOf(snapshot?.url ?? "");
  const watchBadge = watchKind ? (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-medium text-warning"
      title={`${SENSITIVE_SITE_LABEL[watchKind]}站点：这里每一步改动都会先问你`}
    >
      <ShieldAlert className="size-3" />
      值守中
    </span>
  ) : null;

  const run = async (action: () => Promise<unknown> | undefined, fallback: string): Promise<void> => {
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      toast.error(cause instanceof Error ? `${cause.message}${fallback ? `。${fallback}` : ""}` : fallback);
    } finally {
      setBusy(false);
    }
  };

  const loginButton = (
    <Button
      size="sm"
      variant={runtimeState === "idle" ? "default" : "secondary"}
      disabled={busy}
      onClick={() => void run(() => getJinnApi()?.browser.loginIdentity(profileId), "独立 Chrome 窗口没有打开，可以重试；你的日常 Chrome 未受影响。")}
      className="gap-1.5"
    >
      <LogIn className="size-3.5" />
      登录此身份
    </Button>
  );

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-surface-recessed p-6 text-center">
        <Loader2 className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" />
        <p className="text-xs font-medium text-foreground">正在启动独立 Chrome…</p>
        <p className="text-[11px] text-muted-foreground">不会打开可见窗口，也不会影响你的日常 Chrome。</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-surface-recessed p-6">
        <div className="flex max-w-sm flex-col items-center gap-2.5 rounded-xl border border-destructive/30 bg-card p-4 text-center">
          <AlertTriangle className="size-5 text-destructive" />
          <p className="text-xs font-medium text-foreground">独立 Chrome 没有完成这一步</p>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{error}</p>
          <p className="text-[11px] text-muted-foreground">你的日常 Chrome 窗口和 profile 没有被打开或修改。</p>
          <div className="flex items-center gap-2">
            {loginButton}
            {(runtimeState === "user_control" || runtimeState === "login_window") && (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void run(() => getJinnApi()?.browser.handBack(profileId), "没有恢复成功，可以重试。")}
              >
                <RotateCcw className="size-3" />
                交还 {agentName}
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (runtimeState === "login_window" || (runtimeState === "user_control" && !inlineControl && !inlineControlPending)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-surface-recessed p-6">
        <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-warning/40 bg-card p-4 text-center">
          <div className="flex size-10 items-center justify-center rounded-xl border border-warning/35 bg-warning/10 text-warning">
            {runtimeState === "login_window" ? <LogIn className="size-5" /> : <Hand className="size-5" />}
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              {runtimeState === "login_window" ? "请在独立 Chrome 窗口完成登录或验证" : "已打开这个身份的独立 Chrome 窗口"}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              身份：{profileName}。这是该身份专属的 Chrome profile，不是你的日常 Chrome；窗口会短暂取得一次焦点。
              完成后回到这里点「交给 {agentName} 继续」，Agent 会切回无窗口模式接着做；直接关闭 Chrome 窗口会结束本次操作并交还控制权。
            </p>
            {watchBadge && <div className="flex justify-center pt-1">{watchBadge}</div>}
            {snapshot?.url && (
              <p className="truncate text-[11px] text-muted-foreground" title={snapshot.url}>
                {snapshot.url}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="default"
              disabled={busy}
              onClick={() => void run(() => getJinnApi()?.browser.handBack(profileId), `${agentName} 仍在暂停，可重试。`)}
              className="gap-1.5"
            >
              <Play className="size-3.5" />
              交给 {agentName} 继续
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => getJinnApi()?.browser.loginIdentity(profileId), "登录窗口没有重新打开，请重试。")}
            >
              重新打开登录窗口
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (runtimeState === "headless" || inlineControl || inlineControlPending) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-recessed">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {inlineControl ? <Hand className="size-3.5 text-warning" /> : <Globe className="size-3.5" />}
            <span className="truncate">{inlineControlPending ? "等待当前操作结束后接管" : inlineControl ? "你正在操作" : "浏览器预览"} · {profileName}</span>
            {watchBadge}
          </div>
          <div className="flex items-center gap-2">
            {loginButton}
            {inlineControl ? (
              <Button size="sm" disabled={busy} onClick={() => void run(() => getJinnApi()?.browser.handBack(profileId), "交还失败，可以重试。")}>
                <Play className="size-3.5" /> 交给 {agentName} 继续
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={busy || inlineControlPending || !snapshot?.tabId} onClick={() => void run(() => getJinnApi()?.browser.takeOver(snapshot?.tabId ?? profileId), "接管失败，可以重试。")}>
                <Hand className="size-3.5" /> 我来操作
              </Button>
            )}
          </div>
        </div>
        {snapshot?.tabId ? (
          <ChromePagePreview key={snapshot.tabId} profileId={profileId} tabId={snapshot.tabId} interactive={inlineControl} suspended={suspended} />
        ) : (
          <div className="flex flex-1 items-center justify-center p-5 text-xs text-muted-foreground">请在地址栏打开网页。</div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto bg-surface-recessed p-6 text-center">
      <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
        <Globe className="size-5" />
      </div>
      <div className="max-w-sm space-y-1">
        <p className="text-sm font-medium text-foreground">独立 Chrome 浏览器尚未启动</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          每个身份使用自己的 Chrome profile（{profileName}），与你日常 Chrome 完全隔离。可以在上方输入网址，或先打开登录窗口完成站点登录。
        </p>
        <p className="text-[11px] text-muted-foreground">首次从旧内嵌浏览器切换过来时，旧登录态不会自动带入，需要在这个身份里重新登录一次。</p>
      </div>
      {loginButton}
    </div>
  );
}
