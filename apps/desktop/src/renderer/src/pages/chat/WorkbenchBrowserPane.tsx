import { AlertTriangle, AppWindow, Maximize2, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserProfileConfig } from "@shared/domain";
import type { BrowserAgentStatus, BrowserTabSnapshot } from "@shared/ipc";
import { isLightAppTabId } from "@shared/browser";
import { SENSITIVE_SITE_LABEL, sensitiveSiteKindOf } from "@shared/hostBridge";
import { BrowserApprovalRail } from "@/components/domains/BrowserApprovalRail";
import { BrowserControlRail } from "@/components/domains/BrowserControlRail";
import { isBrowserApproval } from "@shared/approvalSurface";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";
import type { WorkbenchTabItem } from "@/store/useAppStore";
import { BrowserStartPane, openWorkbenchPage } from "./BrowserStartPane";
import { ChromeRuntimePane } from "./ChromeRuntimePane";
import { BrowserToolbar, resolveOmniboxTarget } from "./BrowserToolbar";

interface WorkbenchBrowserPaneProps {
  readonly tab: WorkbenchTabItem;
  readonly profileId: string;
  readonly profiles: readonly BrowserProfileConfig[];
  readonly snapshot: BrowserTabSnapshot | undefined;
  readonly overlaySnapshotUrl: string | null;
  readonly guarding: boolean;
}

/**
 * Native Electron `WebContentsView` Workbench Surface:
 * - Renders full 1:1 Retina Chromium natively inside the pane (zero JPEG screencast, zero external Chrome).
 * - Protects all menus/modals/command palettes via Overlay Guard freeze-frame hiding.
 * - Supports zero-restart popout into a larger standalone window when desired.
 */
export function WorkbenchBrowserPane({
  tab,
  profileId,
  profiles,
  snapshot,
  overlaySnapshotUrl,
  guarding,
}: WorkbenchBrowserPaneProps): ReactElement {
  const updateBrowserTabProfile = useAppStore((s) => s.updateBrowserTabProfile);
  const openBrowserTab = useAppStore((s) => s.openBrowserTab);
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const browserState = useAppStore((s) => s.browserState);
  const handoffNotices = useAppStore((s) => s.handoffNotices);
  const setDraft = useAppStore((s) => s.setDraft);

  const status = browserState.agentStatus;
  const agentStatus = status?.threadId && status.threadId !== activeThreadId ? undefined : status;
  const inlineOwner = browserState.inlineControlOwners?.[profileId];
  const ownsControl = !inlineOwner || inlineOwner === activeThreadId;
  const chromeMode = browserState.chromeMode ?? "idle";
  const isChromeRuntime = browserState.runtime === "chrome-profile";
  const isLightAppTab = isLightAppTabId(tab.id);
  const usesChromeRuntime = isChromeRuntime && !isLightAppTab;
  // The store's gate is global for legacy; in Chrome runtime each identity owns its own control state.
  const profileRuntimeState = !ownsControl ? "headless" : isChromeRuntime && !isLightAppTab ? browserState.runtimeProfiles?.[profileId] : undefined;
  let scopedAgentStatus: BrowserAgentStatus | undefined = agentStatus;
  if (isLightAppTab) {
    scopedAgentStatus = undefined;
  } else if (isChromeRuntime) {
    const pendingProfile = browserState.pendingHandoffProfiles?.includes(profileId) === true;
    if (pendingProfile) {
      const noticeReason = handoffNotices[profileId]?.reason ?? null;
      scopedAgentStatus = {
        mode: "handoff",
        tabId: null,
        actionLabel: null,
        reason: noticeReason ?? (agentStatus?.mode === "handoff" ? agentStatus.reason : null),
      };
    } else if (profileRuntimeState === "user_control" || profileRuntimeState === "login_window") {
      scopedAgentStatus = {
        mode: "user_control",
        tabId: null,
        actionLabel: null,
        reason: agentStatus?.mode === "user_control" ? agentStatus.reason : null,
      };
    } else if (agentStatus?.mode === "acting" && browserState.activeProfileId === profileId) {
      scopedAgentStatus = agentStatus;
    } else {
      scopedAgentStatus = agentStatus?.mode === "idle" ? agentStatus : undefined;
    }
  }
  const browserError = usesChromeRuntime
    ? (snapshot?.lastLoadError ?? browserState.runtimeErrors?.[profileId] ?? null)
    : isLightAppTab
      ? (snapshot?.lastLoadError ?? null)
      : (snapshot?.lastLoadError ?? (snapshot ? null : browserState.lastError) ?? null);

  const browserApprovals = pendingApprovals.filter(
    (approval) => isBrowserApproval(approval) && (activeThreadId === null || approval.threadId === activeThreadId),
  );
  const browserApproval = browserApprovals[0] ?? null;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const activeBrowserProfile = profiles.find((p) => p.id === profileId);

  const hasPage = Boolean(snapshot?.url && /^https?:\/\//i.test(snapshot.url));
  const isPoppedOut = (!isChromeRuntime || isLightAppTab) && snapshot?.poppedOut === true;
  // The page the pane shows decides whether the agent works under watch: no site list, four kinds of site.
  const watchKind = sensitiveSiteKindOf(snapshot?.url ?? "");

  useEffect(() => {
    setUrlInput(snapshot?.url ?? "");
  }, [tab.id, snapshot?.url]);

  useEffect(() => {
    void getJinnApi()?.browser.setActiveTab(tab.id).catch(() => undefined);
  }, [tab.id]);

  useEffect(() => {
    const api = getJinnApi();
    if (!api) return;
    const tabId = tab.id;

    if (isChromeRuntime && !isLightAppTab) return;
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
    if (containerRef.current) observer.observe(containerRef.current);
    window.addEventListener("resize", syncBounds);

    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
      void api.browser.setViewport(null, null);
    };
  }, [tab.id, profileId, hasPage, Boolean(browserApproval), agentStatus?.mode, isPoppedOut, isChromeRuntime, isLightAppTab]);

  const handleNavigate = (rawInput: string): void => {
    const target = resolveOmniboxTarget(rawInput);
    if (!target) return;
    setBusyAction(true);
    void openWorkbenchPage(tab.id, profileId, target).finally(() => setBusyAction(false));
  };

  const handleQuotePage = (): void => {
    const liveUrl = snapshot?.url ?? "";
    if (!activeThreadId || !/^https?:\/\//i.test(liveUrl)) return;
    const title = snapshot?.title?.trim() || "当前网页";
    const snippet = `结合右侧浏览器当前页「${title}」（${liveUrl}）：`;
    const current = useAppStore.getState().draftsByThread[activeThreadId] ?? "";
    const nextDraft = current.trim() ? `${current.trimEnd()}\n${snippet}` : snippet;
    setDraft(activeThreadId, nextDraft);
    toast.success("已把当前网页带入对话输入框");
  };

  // The standalone window is only another place to show the page: neither move changes who controls it.
  const handlePopOut = async (): Promise<void> => {
    setBusyAction(true);
    try {
      await getJinnApi()?.browser.popOut(tab.id);
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。页面仍在下方，可直接操作。` : "没能放到独立窗口，请重试；当前网页与登录状态不受影响。");
    } finally {
      setBusyAction(false);
    }
  };

  const handleDock = async (): Promise<void> => {
    setBusyAction(true);
    try {
      const docked = await getJinnApi()?.browser.dock(tab.id);
      if (docked === false) {
        toast.info("这个标签已经在工作台里，无需收回。");
      }
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。窗口还开着，可重试。` : "没能收回工作台，请重试；已登录状态已保留。");
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col">
      <BrowserToolbar
        tabId={tab.id}
        profileId={profileId}
        profiles={profiles}
        snapshot={snapshot}
        agentStatus={scopedAgentStatus}
        urlInput={urlInput}
        onUrlInputChange={setUrlInput}
        onNavigate={handleNavigate}
        onProfileChange={(nextId) => {
          updateBrowserTabProfile(tab.id, nextId);
          void openWorkbenchPage(tab.id, nextId);
        }}
        onNewTabInProfile={() => void openBrowserTab(profileId)}
        onQuotePage={handleQuotePage}
        chromeRuntime={usesChromeRuntime}
        allowControl={!isLightAppTab}
      />

      {!isLightAppTab && (
        <BrowserControlRail tabId={tab.id} profileId={profileId} agentStatus={scopedAgentStatus} chromeRuntime={usesChromeRuntime} inlineControl={ownsControl && browserState.inlineControlProfiles?.includes(profileId) === true} />
      )}

      {browserApproval && (
        <BrowserApprovalRail approval={browserApproval} pendingCount={browserApprovals.length} />
      )}

      {usesChromeRuntime ? (
        <ChromeRuntimePane
          profileId={profileId}
          profileName={activeBrowserProfile?.name ?? profileId}
          snapshot={snapshot}
          runtimeState={
            profileRuntimeState ??
            (browserState.activeProfileId === profileId ? browserState.browserRuntimeState ?? "idle" : "idle")
          }
          error={browserError}
          loading={busyAction}
          inlineControl={ownsControl && browserState.inlineControlProfiles?.includes(profileId) === true}
          inlineControlPending={ownsControl && browserState.inlineControlPendingProfiles?.includes(profileId) === true}
          suspended={guarding}
        />
      ) : (
      /* Native 1:1 Retina WebContentsView mounts precisely over this container */
      <div
        ref={viewportRef}
        data-browser-viewport="native"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-recessed"
      >
        {isPoppedOut ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="flex size-10 items-center justify-center rounded-xl border border-warning/35 bg-warning/10 text-warning">
              <AppWindow className="size-5" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">当前标签已在独立大窗打开</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                和右侧工作台是同一个活页面、同一个身份。关闭这个窗口或点击下方按钮即可收回，无需刷新或重新登录。
              </p>
            </div>
            <Button size="sm" variant="default" disabled={busyAction} onClick={() => void handleDock()}>
              <RotateCcw className="size-3.5" />
              收回工作台
            </Button>
          </div>
        ) : !hasPage ? (
          <BrowserStartPane
            profileName={activeBrowserProfile?.name ?? "这个身份"}
            homeUrl={activeBrowserProfile?.defaultUrl?.trim() || undefined}
            hidden={false}
            onOpenHome={() => void openWorkbenchPage(tab.id, profileId, activeBrowserProfile?.defaultUrl?.trim() || undefined)}
          />
        ) : guarding ? (
          overlaySnapshotUrl ? (
            <img
              src={overlaySnapshotUrl}
              alt={snapshot?.title || "浏览器页面快照"}
              className="h-full w-full object-contain bg-background"
            />
          ) : (
            <BrowserStartPane
              profileName={activeBrowserProfile?.name ?? "这个身份"}
              homeUrl={activeBrowserProfile?.defaultUrl?.trim() || undefined}
              hidden={true}
              onOpenHome={() => undefined}
            />
          )
        ) : snapshot?.crashRecovering ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex max-w-xs flex-col items-center gap-2.5 rounded-xl border border-border bg-card p-4 text-center">
              <RefreshCw className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" />
              <p className="text-xs font-medium text-foreground">网页崩溃了，正在重新打开…</p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">没保存的内容会丢失，登录状态不受影响。</p>
            </div>
          </div>
        ) : browserError ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="flex max-w-xs flex-col items-center gap-2.5 rounded-xl border border-destructive/30 bg-card p-4 text-center">
              <AlertTriangle className="size-5 text-destructive" />
              <p className="text-xs font-medium text-foreground">网页没有打开</p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{browserError}</p>
              <p className="text-[11px] text-muted-foreground">你的日常浏览器与历史登录态未受影响。</p>
              <Button
                size="xs"
                variant="outline"
                disabled={busyAction}
                onClick={() => void openWorkbenchPage(tab.id, profileId, snapshot?.url)}
              >
                <RotateCcw className="size-3" />
                重新加载
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      )}

      {hasPage && !isPoppedOut && (!isChromeRuntime || isLightAppTab) && (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-card/90 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <ShieldCheck className="size-3.5 shrink-0 text-primary" />
            <span className="truncate">
              内置隔离浏览器（{activeBrowserProfile?.name ?? "默认身份"}）· 原生操作与登录，不干扰日常 Chrome
            </span>
            {watchKind && (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                title={`${SENSITIVE_SITE_LABEL[watchKind]}站点：这里每一步改动都会先问你`}
              >
                <ShieldAlert className="size-3" />
                值守中
              </span>
            )}
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={busyAction}
            onClick={() => void handlePopOut()}
            className="h-6 shrink-0 gap-1 px-2 text-[11px]"
          >
            <Maximize2 className="size-3" />
            独立大窗
          </Button>
        </div>
      )}
    </div>
  );
}
