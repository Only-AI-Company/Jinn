import { ArrowDown } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import type { ChatResource } from "@shared/chatResource";
import { formatResourceRef } from "@shared/resourceRefs";
import { DecisionDeck } from "@/components/domains/DecisionDeck";
import { LiveStatus } from "@/components/domains/LiveStatus";
import { ResourcePreview } from "@/components/domains/ResourcePreview";
import { SessionDetailPanel } from "@/components/domains/SessionDetailPanel";
import { Button } from "@/components/ui/button";
import { displayThreadTitle } from "@/lib/draftReferences";
import { getJinnApi } from "@/lib/bridge";
import type { TimelineMessage } from "@/store/chatSlice";
import { useAppStore } from "@/store/useAppStore";
import { getChatView, saveChatView } from "@/store/viewMemory";
import { RoomChat } from "./RoomChat";
import { ChatComposer } from "./ChatComposer";
import { ChatTimeline } from "./ChatTimeline";
import { SessionFloatingCard } from "./SessionFloatingCard";
import { SideChatDrawer, type PendingSideExplain } from "./SideChatDrawer";
import { WorkbenchPanel } from "./WorkbenchPanel";

const NO_MESSAGES: readonly TimelineMessage[] = [];

/**
 * The conversation page: header, the timeline, the live pills, the composer, and the one resource
 * preview dialog. Everything about a message lives in `ChatTimeline`, everything about writing one in
 * `ChatComposer`; this file only wires them and keeps the scroll pinned to the newest output.
 */
export function ChatPage(): ReactElement {
  const threads = useAppStore((s) => s.threads);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const messagesByThread = useAppStore((s) => s.messagesByThread);
  const streamingByThread = useAppStore((s) => s.streamingByThread);
  const sessionRotationByThread = useAppStore((s) => s.sessionRotationByThread);
  const historyLoadingByThread = useAppStore((s) => s.historyLoadingByThread);
  const historyErrorByThread = useAppStore((s) => s.historyErrorByThread);
  const partners = useAppStore((s) => s.partners);
  const models = useAppStore((s) => s.models);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const loadThreadHistory = useAppStore((s) => s.loadThreadHistory);
  const updateThread = useAppStore((s) => s.updateThread);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const setDraft = useAppStore((s) => s.setDraft);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedRef = useRef(true);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [previewResource, setPreviewResource] = useState<ChatResource | null>(null);
  const [sideOpen, setSideOpen] = useState(false);
  const [sideCount, setSideCount] = useState(0);
  const [pendingExplain, setPendingExplain] = useState<PendingSideExplain | null>(null);
  // The read-only session detail (04): opens over the right side, closes with Esc or the switch.
  const [detailOpen, setDetailOpen] = useState(false);

  const thread = activeThreadId ? (threads.find((t) => t.id === activeThreadId) ?? null) : null;
  const threadPartner = thread ? (partners.find((p) => p.id === thread.partnerId) ?? null) : null;
  const isExternalDirectChat = threadPartner !== null && threadPartner.runtime !== "pi-session";
  const threadTitle = thread ? displayThreadTitle(thread.title, partners) : "";
  const messages = activeThreadId ? (messagesByThread[activeThreadId] ?? NO_MESSAGES) : NO_MESSAGES;
  const isStreaming = activeThreadId ? Boolean(streamingByThread[activeThreadId]) : false;
  const historyLoading = activeThreadId ? Boolean(historyLoadingByThread[activeThreadId]) : false;
  const historyError = activeThreadId ? Boolean(historyErrorByThread[activeThreadId]) : false;
  const hasAnyAuthModel = models.some((m) => m.hasAuth);

  const lastMsg = messages[messages.length - 1];
  const lastMsgTextLen = lastMsg?.text.length ?? 0;
  // Height also changes when a step finishes or fails without the step count changing.
  const lastMsgStepStates = lastMsg?.steps ? lastMsg.steps.map((step) => step.status).join(",") : "";

  // Every thread starts pinned to its newest output — except when a saved view says the person was
  // reading somewhere specific in this same thread (a settings round trip, not a fresh open).
  useEffect(() => {
    pinnedRef.current = true;
    setScrolledUp(false);
    setSideOpen(false);
    setPendingExplain(null);
    setSideCount(0);
    const saved = activeThreadId ? getChatView(activeThreadId) : null;
    if (saved) {
      pinnedRef.current = saved.pinned;
      setScrolledUp(!saved.pinned);
    }
    const api = getJinnApi();
    if (!activeThreadId || !api || typeof api.sideChat?.count !== "function") return;
    let alive = true;
    void api.sideChat
      .count(activeThreadId)
      .then((n) => {
        if (alive) setSideCount(n);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [activeThreadId]);

  // Keep the active thread's scroll and composer focus/selection updated during live interaction so
  // switching threads never reads the newly mounted thread's DOM inside a stale cleanup closure.
  useEffect(() => {
    if (!activeThreadId) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    const recordComposer = (focused: boolean): void => {
      const prev = getChatView(activeThreadId);
      saveChatView(activeThreadId, {
        scrollTop: prev?.scrollTop ?? scrollRef.current?.scrollTop ?? 0,
        pinned: prev?.pinned ?? pinnedRef.current,
        selectionStart: textarea.selectionStart,
        selectionEnd: textarea.selectionEnd,
        composerFocused: focused,
      });
    };
    const onActive = (): void => recordComposer(document.activeElement === textarea);
    const onBlur = (event: FocusEvent): void => {
      // Leaving via the sidebar (e.g. clicking Settings) blurs the textarea right before unmount;
      // keep composerFocused true so returning puts the cursor back where the person was typing.
      const nextTarget = event.relatedTarget as HTMLElement | null;
      const leavingViaSidebar = Boolean(nextTarget?.closest("aside"));
      recordComposer(leavingViaSidebar);
    };
    textarea.addEventListener("focus", onActive);
    textarea.addEventListener("select", onActive);
    textarea.addEventListener("keyup", onActive);
    textarea.addEventListener("mouseup", onActive);
    textarea.addEventListener("blur", onBlur);
    return () => {
      textarea.removeEventListener("focus", onActive);
      textarea.removeEventListener("select", onActive);
      textarea.removeEventListener("keyup", onActive);
      textarea.removeEventListener("mouseup", onActive);
      textarea.removeEventListener("blur", onBlur);
    };
  }, [activeThreadId, thread?.id]);

  // Once the history settles, put scroll and (only when it actually held focus) the composer cursor back.
  const restoredRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!activeThreadId || historyLoading) return;
    if (restoredRef.current === activeThreadId) return;
    restoredRef.current = activeThreadId;
    const saved = getChatView(activeThreadId);
    if (!saved) return;
    const el = scrollRef.current;
    if (el && messages.length > 0) {
      el.scrollTop = saved.pinned ? el.scrollHeight : saved.scrollTop;
    }
    const textarea = textareaRef.current;
    if (saved.composerFocused && textarea) {
      textarea.focus();
      if (saved.selectionStart !== null && saved.selectionEnd !== null) {
        textarea.setSelectionRange(saved.selectionStart, saved.selectionEnd);
      }
    }
  }, [activeThreadId, historyLoading, messages.length]);

  const insertIntoComposer = useCallback(
    (snippet: string): void => {
      if (!activeThreadId) return;
      const existing = useAppStore.getState().draftsByThread[activeThreadId] ?? "";
      setDraft(activeThreadId, existing.trim() ? `${existing.trimEnd()}\n\n${snippet}` : snippet);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [activeThreadId, setDraft],
  );

  const handleExplainSelection = useCallback((quote: string, contextSnippet: string): void => {
    setPendingExplain({ quote, contextSnippet });
    setSideOpen(true);
  }, []);

  const handleQuoteSelection = useCallback(
    (quote: string): void => {
      const quoted = quote
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      insertIntoComposer(`${quoted}\n\n`);
    },
    [insertIntoComposer],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeThreadId, messages.length, lastMsgTextLen, lastMsgStepStates, isStreaming, workbenchOpen]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    pinnedRef.current = pinned;
    setScrolledUp(!pinned);
    if (activeThreadId) {
      const prev = getChatView(activeThreadId);
      saveChatView(activeThreadId, {
        scrollTop: el.scrollTop,
        pinned,
        selectionStart: prev?.selectionStart ?? null,
        selectionEnd: prev?.selectionEnd ?? null,
        composerFocused: prev?.composerFocused ?? false,
      });
    }
  };

  const scrollToBottom = (): void => {
    pinnedRef.current = true;
    setScrolledUp(false);
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      if (activeThreadId) {
        const prev = getChatView(activeThreadId);
        saveChatView(activeThreadId, {
          scrollTop: el.scrollTop,
          pinned: true,
          selectionStart: prev?.selectionStart ?? null,
          selectionEnd: prev?.selectionEnd ?? null,
          composerFocused: prev?.composerFocused ?? false,
        });
      }
    }
  };

  const chatColumn = thread && activeThreadId ? (
    <div
      data-resource-ref={formatResourceRef({ kind: "thread", target: thread.id })}
      className="relative flex h-full min-w-0 flex-1 flex-col bg-background"
    >
      {/* Seamless borderless session strip + expandable top-right floating card */}
      <SessionFloatingCard
        thread={thread}
        threadTitle={threadTitle}
        partner={threadPartner}
        isStreaming={isStreaming}
        isSessionRotating={sessionRotationByThread?.[thread.id] === "rotating"}
        detailOpen={detailOpen}
        sideOpen={sideOpen}
        sideCount={sideCount}
        onToggleDetail={() => setDetailOpen((prev) => !prev)}
        onToggleSide={() => setSideOpen((prev) => !prev)}
      />

      {thread.room ? <RoomChat key={thread.id} thread={thread}/> : <>
      {/* Cold-start onboarding banner: only applies to Jinn's own Pi model setup, not external direct chats */}
      {!isExternalDirectChat && !hasAnyAuthModel && (
        <div className="mx-auto mt-2 flex w-full max-w-[720px] items-center justify-between gap-3 rounded-xl bg-primary/10 px-4 py-2.5 text-xs">
          <span>尚未配置模型密钥。填好常用服务商 API Key（存入 macOS 钥匙串）即可开始使用。</span>
          <Button size="xs" variant="default" onClick={() => openSettingsTab("models")}>
            前往配置
          </Button>
        </div>
      )}

      <ChatTimeline
        thread={thread}
        partnerId={threadPartner?.id}
        partnerName={threadPartner?.name ?? null}
        partnerAvatar={threadPartner?.avatar}
        messages={messages}
        historyLoading={historyLoading}
        historyError={historyError}
        isStreaming={isStreaming}
        scrollRef={scrollRef}
        onScroll={handleScroll}
        onRetryHistory={() => void loadThreadHistory(thread.id, true)}
        onOpenResource={setPreviewResource}
        onExplainSelection={handleExplainSelection}
        onQuoteSelection={handleQuoteSelection}
      />

      {/* Soft 48px bottom fade mask + centered scroll-to-bottom button anchored inside the opaque lower zone */}
      <div className="pointer-events-none relative z-10 h-0 w-full">
        <div className="absolute right-0 bottom-0 left-0 h-12 bg-gradient-to-t from-background via-background/85 to-transparent" />
        {scrolledUp && (
          <Button
            type="button"
            size="icon-xs"
            variant="secondary"
            onClick={scrollToBottom}
            aria-label="回到最新"
            title="回到最新"
            className="pointer-events-auto absolute bottom-1.5 left-1/2 size-7 -translate-x-1/2 rounded-full border border-border/80 bg-background text-foreground shadow-floating hover:bg-accent"
          >
            <ArrowDown className="size-3.5" />
          </Button>
        )}
      </div>

      {/* Anchored horizontal slide deck for waiting approvals & proposals, above the composer */}
      <DecisionDeck threadId={thread.id} />

      {/* What is happening and for how long, in words: the title's dot alone does not say why
          nothing is on screen yet, or that a slow model can still be stopped. Above the composer,
          so it stays in view while scrolled up. */}
      {isStreaming && (
        <div className="shrink-0 px-6">
          <div className="mx-auto w-full max-w-[720px]">
            <LiveStatus threadId={thread.id} />
          </div>
        </div>
      )}

      <ChatComposer
        threadId={thread.id}
        partnerId={threadPartner?.id}
        workspacePaths={thread.workspacePaths}
        isStreaming={isStreaming}
        canSwitchPartner={messages.length === 0 && !isStreaming && !historyLoading}
        onSwitchPartner={(partner) => {
          if (partner.id === thread.partnerId) return;
          const nextWorkspace = thread.workspacePaths.length === 0 ? partner.defaultCwd?.trim() || undefined : undefined;
          void updateThread(thread.id, {
            partnerId: partner.id,
            ...(nextWorkspace ? { workspacePath: nextWorkspace } : {}),
          });
          requestAnimationFrame(() => textareaRef.current?.focus());
        }}
        textareaRef={textareaRef}
        onOpenResource={setPreviewResource}
        onSend={() => {
          pinnedRef.current = true;
        }}
      />

      </>}
      <ResourcePreview resource={previewResource} onClose={() => setPreviewResource(null)} />
      {sideOpen && (
        <SideChatDrawer
          threadId={thread.id}
          pendingExplain={pendingExplain}
          onPendingConsumed={() => setPendingExplain(null)}
          onCountChange={setSideCount}
          onBringToMain={(text) => {
            setSideOpen(false);
            insertIntoComposer(text);
          }}
          onClose={() => setSideOpen(false)}
        />
      )}
      {detailOpen && <SessionDetailPanel threadId={thread.id} onClose={() => setDetailOpen(false)} />}
    </div>
  ) : (
    <div className="flex h-full flex-1 items-center justify-center text-xs text-muted-foreground">正在准备对话…</div>
  );

  if (!workbenchOpen) {
    return chatColumn;
  }

  return (
    <div className="relative h-full w-full">
      <Group orientation="horizontal" className="h-full w-full">
        <Panel defaultSize={56} minSize={38}>
          {chatColumn}
        </Panel>
        <Separator className="w-1 bg-transparent transition-colors hover:bg-primary/40" />
        <Panel defaultSize={44} minSize={28}>
          <WorkbenchPanel />
        </Panel>
      </Group>
    </div>
  );
}
