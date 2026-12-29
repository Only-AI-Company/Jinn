import {
  ArrowLeft,
  ArrowRight,
  Code2,
  Copy,
  ExternalLink,
  Hand,
  Lock,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserProfileConfig } from "@shared/domain";
import type { BrowserAgentStatus, BrowserTabSnapshot } from "@shared/ipc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getJinnApi } from "@/lib/bridge";
import { useOverlayGuard } from "@/store/overlayRegistry";

export interface BrowserToolbarProps {
  readonly tabId: string;
  readonly profileId: string;
  readonly profiles: readonly BrowserProfileConfig[];
  readonly snapshot: BrowserTabSnapshot | undefined;
  readonly agentStatus: BrowserAgentStatus | undefined;
  readonly urlInput: string;
  readonly onUrlInputChange: (value: string) => void;
  readonly onNavigate: (rawInput: string) => void;
  readonly onProfileChange: (nextProfileId: string) => void;
  readonly onNewTabInProfile: () => void;
  readonly onQuotePage: () => void;
  /** Real-Chrome runtime has no embedded view (no devtools menu for it); keep controls meaningful. */
  readonly chromeRuntime?: boolean;
  /** Light-app tabs are not browser targets; hide takeover/handoff controls that would address a browser profile. */
  readonly allowControl?: boolean;
}

/** Converts an omnibox entry into either a direct URL or a Google search URL when plain keywords are typed. */
export function resolveOmniboxTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const looksLikeHost = !/\s/.test(trimmed) && (trimmed.includes(".") || /^localhost(:\d+)?(\/|$)/i.test(trimmed));
  if (looksLikeHost) return `https://${trimmed}`;
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

/**
 * Real browser toolbar (Back / Forward / Reload-or-Stop / Omnibox / Ask-about-page / More menu),
 * with every popup protected by Overlay Guard so the native WebContentsView never covers menus.
 */
export function BrowserToolbar({
  tabId,
  profileId,
  profiles,
  snapshot,
  agentStatus,
  urlInput,
  onUrlInputChange,
  onNavigate,
  onProfileChange,
  onNewTabInProfile,
  onQuotePage,
  chromeRuntime = false,
  allowControl = true,
}: BrowserToolbarProps): ReactElement {
  const [profileSelectOpen, setProfileSelectOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(profileSelectOpen || moreMenuOpen);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const handleOutside = (event: MouseEvent): void => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) setMoreMenuOpen(false);
    };
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [moreMenuOpen]);

  const liveUrl = snapshot?.url ?? "";
  const isHttpPage = /^https?:\/\//i.test(liveUrl);
  const isHttps = /^https:\/\//i.test(liveUrl);
  const isLoading = Boolean(snapshot?.loading);
  const canGoBack = Boolean(snapshot?.canGoBack);
  const canGoForward = Boolean(snapshot?.canGoForward);
  const inHeadedControl = agentStatus?.mode === "user_control";
  const awaitingHandoff = agentStatus?.mode === "handoff";
  const controlTarget = chromeRuntime ? profileId : tabId;
  const chromeLocked = chromeRuntime && (awaitingHandoff || inHeadedControl);

  const runBrowserAction = (promise: Promise<unknown> | undefined, fallbackMsg: string): void => {
    if (!promise) return;
    void promise.catch((err: unknown) => {
      toast.error(err instanceof Error ? `${err.message}；当前网页与日常浏览器不受影响。` : fallbackMsg);
    });
  };

  const copyCurrentUrl = async (): Promise<void> => {
    setMoreMenuOpen(false);
    if (!isHttpPage) return;
    try {
      await navigator.clipboard.writeText(liveUrl);
      toast.success("已复制当前网页链接");
    } catch {
      toast.error("复制链接失败，请手动从地址栏复制；网页不受影响。");
    }
  };

  return (
    <div className="relative border-b border-border">
      <div className="flex items-center gap-1 p-1.5">
        <Select value={profileId} disabled={chromeLocked} onOpenChange={setProfileSelectOpen} onValueChange={onProfileChange}>
          <SelectTrigger size="sm" aria-label="选择内置浏览器身份" className="h-7 w-28 shrink-0 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {profiles.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Button
          size="icon-sm"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="后退"
          title={canGoBack && !chromeLocked ? "后退" : chromeLocked ? "请先完成当前登录或接管" : "没有上一页可返回"}
          disabled={!canGoBack || chromeLocked}
          onClick={() => runBrowserAction(getJinnApi()?.browser.goBack(tabId), "后退失败，请重试；网页不受影响。")}
        >
          <ArrowLeft className="size-3.5" />
        </Button>

        <Button
          size="icon-sm"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="前进"
          title={canGoForward && !chromeLocked ? "前进" : chromeLocked ? "请先完成当前登录或接管" : "没有下一页可前进"}
          disabled={!canGoForward || chromeLocked}
          onClick={() => runBrowserAction(getJinnApi()?.browser.goForward(tabId), "前进失败，请重试；网页不受影响。")}
        >
          <ArrowRight className="size-3.5" />
        </Button>

        <Button
          size="icon-sm"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label={isLoading ? "停止加载" : "刷新页面"}
          title={chromeLocked ? "请先完成当前登录或接管" : isLoading ? "停止加载" : "刷新页面"}
          disabled={chromeLocked}
          onClick={() =>
            runBrowserAction(
              isLoading ? getJinnApi()?.browser.stopLoading(tabId) : getJinnApi()?.browser.reload(tabId),
              isLoading ? "停止加载失败，请重试。" : "刷新页面失败，请重试。",
            )
          }
        >
          {isLoading ? <X className="size-3.5" /> : <RefreshCw className="size-3.5" />}
        </Button>

        <div className="relative flex min-w-0 flex-1 items-center">
          {isHttps && (
            <Lock
              aria-hidden="true"
              className="pointer-events-none absolute left-2 size-3 text-muted-foreground/80"
            />
          )}
          <Input
            size="sm"
            disabled={chromeLocked}
            value={urlInput}
            onChange={(e) => onUrlInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) onNavigate(e.currentTarget.value);
            }}
            placeholder="输入网址回车打开（与日常 Chrome 完全隔离）"
            className={`h-7 flex-1 text-xs ${isHttps ? "pl-6" : ""}`}
          />
        </div>

        {allowControl && (
          <Button
            size="icon-sm"
            variant={inHeadedControl || awaitingHandoff ? "secondary" : "ghost"}
            className="size-7 shrink-0"
            disabled={awaitingHandoff}
            aria-label={awaitingHandoff ? "等待你完成登录或验证" : inHeadedControl ? "交还给 Agent" : "我来操作"}
            title={
              inHeadedControl
                ? "把浏览器交还给 Agent 继续"
                : awaitingHandoff
                  ? "请在已打开的登录窗口或登录卡片完成操作，再点「继续」"
                  : "由你来操作这个网页，Agent 暂停，做完再交还"
            }
            onClick={() => {
              if (awaitingHandoff) return;
              runBrowserAction(
                inHeadedControl ? getJinnApi()?.browser.handBack(controlTarget) : getJinnApi()?.browser.takeOver(tabId),
                inHeadedControl ? "交还浏览器失败，请重试；登录态已保留。" : "接管浏览器失败，请重试；页面没有变化。",
              );
            }}
          >
            <Hand className="size-3.5" />
          </Button>
        )}

        <Button
          size="icon-sm"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="引用当前页到对话"
          title={isHttpPage ? "把当前网页标题与链接带入对话" : "先打开网页再引用到对话"}
          disabled={!isHttpPage}
          onClick={onQuotePage}
        >
          <MessageSquarePlus className="size-3.5" />
        </Button>

        <div ref={moreRef} className="relative shrink-0">
          <Button
            size="icon-sm"
            variant={moreMenuOpen ? "secondary" : "ghost"}
            className="size-7"
            aria-label="浏览器更多操作"
            title="更多浏览器操作"
            onClick={() => setMoreMenuOpen((open) => !open)}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
          {moreMenuOpen && (
            <div className="absolute right-0 top-8 z-50 w-48 rounded-xl border border-border bg-popover p-1 shadow-xl">
              <button
                type="button"
                disabled={!isHttpPage}
                onClick={() => void copyCurrentUrl()}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
              >
                <Copy className="size-3.5 text-muted-foreground" />
                <span>复制当前链接</span>
              </button>
              <button
                type="button"
                disabled={!isHttpPage}
                onClick={() => {
                  setMoreMenuOpen(false);
                  if (isHttpPage) void getJinnApi()?.browser.openExternal(liveUrl);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
              >
                <ExternalLink className="size-3.5 text-muted-foreground" />
                <span>在系统浏览器打开</span>
              </button>
              <button
                type="button"
                disabled={chromeLocked}
                onClick={() => {
                  setMoreMenuOpen(false);
                  if (chromeLocked) return;
                  onNewTabInProfile();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
              >
                <Plus className="size-3.5 text-muted-foreground" />
                <span>用当前身份新建标签</span>
              </button>
              {allowControl && (
                <button
                  type="button"
                  disabled={awaitingHandoff}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    if (awaitingHandoff) return;
                    runBrowserAction(
                      inHeadedControl ? getJinnApi()?.browser.handBack(controlTarget) : getJinnApi()?.browser.takeOver(tabId),
                      inHeadedControl ? "交还浏览器失败，请重试。" : "接管浏览器失败，请重试。",
                    );
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
                >
                  <Hand className="size-3.5 text-muted-foreground" />
                  <span>{awaitingHandoff ? "等待你完成登录或验证" : inHeadedControl ? "收回并交还给 Agent" : "我来操作（Agent 暂停）"}</span>
                </button>
              )}
              {!chromeRuntime && (
                <>
                  <div className="my-1 border-t border-border" />
                  <button
                    type="button"
                    disabled={!isHttpPage}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      runBrowserAction(getJinnApi()?.browser.openDevTools(tabId), "打开开发者工具失败，请重试。");
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent disabled:opacity-40"
                  >
                    <Code2 className="size-3.5 text-muted-foreground" />
                    <span>打开开发者工具</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {isLoading && (
        <div
          aria-hidden="true"
          className="h-[2px] w-full overflow-hidden bg-primary/15"
        >
          <div className="h-full w-2/5 animate-pulse bg-primary motion-reduce:animate-none" />
        </div>
      )}
    </div>
  );
}
