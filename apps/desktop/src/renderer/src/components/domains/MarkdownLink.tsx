import { BookOpen, Copy, ExternalLink, Globe } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

const OPEN_DELAY_MS = 260;
const CLOSE_DELAY_MS = 180;
const EDGE = 10;

function isHttpUrl(href: string | undefined): href is string {
  return typeof href === "string" && /^https?:\/\//iu.test(href.trim());
}

function formatLinkPreview(href: string): string {
  try {
    const parsed = new URL(href);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    const raw = `${parsed.hostname.replace(/^www\./u, "")}${path}`;
    return raw.length > 42 ? `${raw.slice(0, 41)}…` : raw;
  } catch {
    return href.length > 42 ? `${href.slice(0, 41)}…` : href;
  }
}

export function MarkdownLink({
  href,
  children,
  className,
  node: _node,
  ...rest
}: ComponentPropsWithoutRef<"a"> & { readonly node?: unknown }): ReactElement {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ readonly left: number; readonly top: number } | null>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useOverlayGuard(open);

  const clearTimer = useCallback((): void => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearTimer(), [clearTimer]);

  if (!isHttpUrl(href)) {
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  }

  const safeHref = href.trim();

  const openInBuiltIn = (): void => {
    setOpen(false);
    void useAppStore.getState().openBrowserTab(undefined, safeHref);
  };

  const openInExternal = (): void => {
    setOpen(false);
    void getJinnApi()?.browser.openExternal(safeHref);
  };

  const copyHref = (): void => {
    setOpen(false);
    void navigator.clipboard.writeText(safeHref).then(
      () => toast.success("已复制链接"),
      () => toast.error("复制链接失败"),
    );
  };

  const askAssistantToRead = (): void => {
    setOpen(false);
    const state = useAppStore.getState();
    const tid = state.activeThreadId;
    if (!tid) return;
    const existing = state.draftsByThread[tid] ?? "";
    const prompt = `请用内置浏览器打开并阅读这个页面，提炼核心要点：${safeHref}`;
    state.setDraft(tid, existing.trim() ? `${existing.trimEnd()}\n${prompt}` : prompt);
    toast.success("已填入输入框，回车即可让助手读取");
  };

  const scheduleOpen = (): void => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      const rect = linkRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = 280;
      const left = Math.max(EDGE, Math.min(rect.left, window.innerWidth - EDGE - width));
      const top = rect.top > 52 ? rect.top - 40 : rect.bottom + 6;
      setPos({ left, top });
      setOpen(true);
    }, OPEN_DELAY_MS);
  };

  const scheduleClose = (): void => {
    clearTimer();
    timerRef.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  };

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) {
      openInExternal();
    } else {
      openInBuiltIn();
    }
  };

  return (
    <>
      <a
        ref={linkRef}
        href={safeHref}
        onClick={handleClick}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        title="左键在内置浏览器打开；Cmd/Ctrl + 点击用系统浏览器打开"
        className={cn(
          "cursor-pointer text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:decoration-primary",
          className,
        )}
        {...rest}
      >
        {children}
      </a>
      {open &&
        pos &&
        createPortal(
          <div
            onMouseEnter={clearTimer}
            onMouseLeave={scheduleClose}
            style={{ left: pos.left, top: pos.top }}
            className="fixed z-[135] flex items-center gap-1 rounded-lg border border-border bg-popover px-2 py-1 text-[11px] text-popover-foreground shadow-raised"
          >
            <span className="max-w-[160px] truncate text-muted-foreground" title={safeHref}>
              {formatLinkPreview(safeHref)}
            </span>
            <button
              type="button"
              title="在右侧内置浏览器打开"
              onClick={openInBuiltIn}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Globe className="size-3.5" />
            </button>
            <button
              type="button"
              title="在系统浏览器打开"
              onClick={openInExternal}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ExternalLink className="size-3.5" />
            </button>
            <button
              type="button"
              title="复制链接"
              onClick={copyHref}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Copy className="size-3.5" />
            </button>
            <button
              type="button"
              title="让助手读取此页"
              onClick={askAssistantToRead}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <BookOpen className="size-3.5" />
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
