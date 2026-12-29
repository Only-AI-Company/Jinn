import { AlertTriangle, CircleAlert, CircleCheck, Info, Loader2, X } from "lucide-react";
import { useEffect, type CSSProperties, type ReactElement } from "react";
import { Toaster, toast } from "sonner";
import { CommandPalette } from "@/components/domains/CommandPalette";
import { ErrorBoundary } from "@/components/domains/ErrorBoundary";
import { JobRuntimeDrawer } from "@/components/domains/JobRuntimeDrawer";
import { NotificationCenter } from "@/components/domains/NotificationCenter";
import { ResourceFocusEffect } from "@/components/domains/ResourceFocusEffect";
import { ResourceRefPreviewDialog } from "@/components/domains/ResourceRefPreviewDialog";
import { getJinnApi } from "@/lib/bridge";
import { ChatPage } from "@/pages/chat/ChatPage";
import { AppsPage } from "@/pages/apps/AppsPage";
import { GoalsPage } from "@/pages/goals/GoalsPage";
import { InboxPage } from "@/pages/inbox/InboxPage";
import { AssetsPage } from "@/pages/assets/AssetsPage";
import { MemoryPage } from "@/pages/memory/MemoryPage";
import { PartnersPage } from "@/pages/partners/PartnersPage";
import { ResourceLibraryPage } from "@/pages/resources/ResourceLibraryPage";
import { SettingsPage } from "@/pages/settings/SettingsPage";
import { AppShell } from "@/shell/AppShell";
import { useAppStore, type AppPageId } from "@/store/useAppStore";

export function App(): ReactElement {
  const page = useAppStore((s) => s.page);
  const theme = useAppStore((s) => s.config?.theme ?? "system");
  const bootstrap = useAppStore((s) => s.bootstrap);
  const handleChatEvent = useAppStore((s) => s.handleChatEvent);
  const handleBrowserState = useAppStore((s) => s.handleBrowserState);
  const handleTerminalEvent = useAppStore((s) => s.handleTerminalEvent);
  const handleDomainChanged = useAppStore((s) => s.handleDomainChanged);
  const handleNotificationChanged = useAppStore((s) => s.handleNotificationChanged);

  useEffect(() => {
    void bootstrap();
    const api = getJinnApi();
    if (!api) return;
    const unsubChat = api.chat.onEvent(handleChatEvent);
    const unsubBridge = api.chat.onExternalMessageAccepted?.((threadId) => {
      void api.chat.listThreads().then((threads) => {
        useAppStore.setState({ threads });
        const state = useAppStore.getState();
        // Refresh history if the affected thread is already active; do not steal focus when user is elsewhere.
        if (state.activeThreadId === threadId) {
          void state.loadThreadHistory(threadId, true);
        }
      }).catch(() => toast.warning("外部消息已接收，请刷新会话列表查看。"));
    });
    const unsubBrowser = api.browser.onState(handleBrowserState);
    const unsubTerminal = api.terminal.onEvent(handleTerminalEvent);
    const unsubDomain = api.onDomainChanged(handleDomainChanged);
    const unsubNotifications = api.notifications.onChanged(handleNotificationChanged);
    // Subscribed first: what the host held for this page goes out once it hears this page is listening.
    const unsubNotices = api.onAppNotice((notice) => {
      const quickRecovery =
        notice.action === "continue-thread" ||
        notice.action === "open-telemetry" ||
        notice.action === "open-goals";
      const description = notice.body.trim();
      toast.warning(notice.title, {
        description: description || undefined,
        closeButton: true,
        // Actionable crash-recovery cards auto-clear after 30s if ignored; security/data warnings stay longer.
        duration: quickRecovery ? 30_000 : 10 * 60 * 1000,
        action: notice.action
          ? {
              label: notice.actionLabel ?? "查看",
              onClick: () => {
                if (notice.action === "open-data-dir") {
                  void api.settings.openDataDir();
                } else if (notice.action === "continue-thread" && notice.threadId) {
                  const threadId = notice.threadId;
                  const store = useAppStore.getState();
                  // Send only after the original conversation's history is loaded: a send racing the
                  // history read would be overwritten by the older history and vanish from the timeline.
                  void store.setActiveThread(threadId).then(() => {
                    void useAppStore.getState().sendMessage(
                      threadId,
                      "上次执行因应用退出中断，请先检查刚才已完成的进度，接着把剩下的部分做完。",
                    );
                  });
                } else if (notice.action === "open-telemetry") {
                  useAppStore.getState().openSettingsTab("telemetry");
                } else if (notice.action === "open-goals") {
                  useAppStore.getState().setPage("goals");
                }
              },
            }
          : undefined,
      });
    });
    void api.settings.rendererReady().catch(() => undefined);
    // A window opened again while the host still runs the interface it was started with has none of the
    // step interfaces yet (a development instance does not rebuild them): then steps are simply not
    // shown — a throw in this effect would take the whole interface down.
    // Steps waiting for the person's word: read once now, then whenever any of them changes.
    void useAppStore.getState().loadProposals();
    const unsubProposals = api.proposals?.onChanged(() => {
      void useAppStore.getState().handleProposalsChanged();
    });
    // A system notice about a conversation was clicked: bring that conversation into view.
    const unsubFocus = api.onFocusResource?.((target) => {
      void useAppStore.getState().focusResource(target.ref, target.page as AppPageId);
    });
    return () => {
      unsubChat();
      unsubBridge?.();
      unsubBrowser();
      unsubTerminal();
      unsubDomain();
      unsubNotifications();
      unsubNotices();
      unsubProposals?.();
      unsubFocus?.();
    };
  }, [bootstrap, handleChatEvent, handleBrowserState, handleTerminalEvent, handleDomainChanged, handleNotificationChanged]);

  return (
    <ErrorBoundary>
      <ResourceFocusEffect />
      <AppShell>
        {page === "chat" && <ChatPage />}
        {page === "inbox" && <InboxPage />}
        {page === "goals" && <GoalsPage />}
        {page === "partners" && <PartnersPage />}
        {page === "memory" && <MemoryPage />}
        {page === "assets" && <AssetsPage />}
        {page === "apps" && <AppsPage />}
        {page === "resources" && <ResourceLibraryPage />}
        {page === "settings" && <SettingsPage />}
      </AppShell>
      <CommandPalette />
      <NotificationCenter />
      <JobRuntimeDrawer />
      <ResourceRefPreviewDialog />
      {/* 全局瞬态反馈：严格复用 tokens.css 语义令牌（bg-popover / border-border / shadow-floating / rounded-xl），
          与 Popover / Dialog / Card 保持一致，避免与右下角输入区及左下角审批条重叠。 */}
      <Toaster
        position="top-center"
        theme={theme}
        visibleToasts={3}
        offset={16}
        gap={8}
        style={{ "--width": "380px" } as CSSProperties}
        icons={{
          success: <CircleCheck className="size-4" />,
          warning: <AlertTriangle className="size-4" />,
          error: <CircleAlert className="size-4" />,
          info: <Info className="size-4" />,
          loading: <Loader2 className="size-4 animate-spin" />,
          close: <X className="size-3.5" />,
        }}
        toastOptions={{
          unstyled: false,
          classNames: {
            toast:
              "!w-full !rounded-xl !border !border-border !bg-popover !px-3.5 !py-2.5 !gap-2.5 !font-sans !text-popover-foreground !shadow-floating [&:has([data-description])]:!items-start [&:has([data-description])_[data-icon]]:!mt-0.5 [&:has([data-description])_[data-close-button]]:!-mt-0.5",
            content: "!gap-0.5",
            title: "!text-[13px] !font-medium !leading-snug !text-foreground",
            description: "!text-[12px] !leading-snug !text-muted-foreground",
            icon: "!m-0 !flex !size-4 !shrink-0 !items-center !justify-center [&>svg]:!m-0 [&>svg]:!size-4",
            actionButton:
              "!ml-1.5 !h-7 !shrink-0 !rounded-md !bg-primary-action !px-2.5 !text-[12px] !font-medium !text-primary-action-foreground !shadow-primary-action hover:!opacity-90 !transition-opacity",
            cancelButton:
              "!h-7 !shrink-0 !rounded-md !bg-transparent !px-2 !text-[12px] !font-medium !text-muted-foreground hover:!bg-accent hover:!text-foreground !transition-colors",
            closeButton:
              "!static !order-last !transform-none !m-0 !ml-0.5 !flex !size-6 !shrink-0 !items-center !justify-center !rounded-md !border-0 !bg-transparent !text-muted-foreground hover:!bg-accent hover:!text-foreground !transition-colors [&>svg]:!size-3.5",
            error: "[&_[data-icon]]:!text-destructive",
            warning: "[&_[data-icon]]:!text-warning",
            success: "[&_[data-icon]]:!text-success",
            info: "[&_[data-icon]]:!text-primary",
          },
        }}
      />
    </ErrorBoundary>
  );
}
