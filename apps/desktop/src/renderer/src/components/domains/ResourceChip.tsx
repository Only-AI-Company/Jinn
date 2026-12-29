import {
  AppWindow,
  Brain,
  Briefcase,
  Clock,
  ClipboardList,
  Database,
  PackageCheck,
  Cpu,
  FileText,
  HardDrive,
  Inbox,
  Link2,
  MessageSquare,
  MessageSquareText,
  NotebookPen,
  Paperclip,
  Plug,
  Puzzle,
  Send,
  Server,
  ShieldCheck,
  Sparkles,
  Target,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useOverlayGuard } from "@/store/overlayRegistry";
import type { ResourceKind } from "@shared/resourceRefs";
import { formatResourceRef, parseResourceRef, resourceKindLabel } from "@shared/resourceRefs";
import { cn } from "@/lib/cn";
import { LightAppInlineCard } from "@/components/domains/LightAppInlineCard";
import { useAppStore } from "@/store/useAppStore";

const ICONS: Readonly<Record<ResourceKind, LucideIcon>> = {
  partner: Users,
  provider: Server,
  file: FileText,
  attachment: Paperclip,
  blob: HardDrive,
  note: NotebookPen,
  memory: Brain,
  skill: Sparkles,
  goal: Target,
  rhythm: Clock,
  inbox: Inbox,
  thread: MessageSquare,
  message: MessageSquareText,
  model: Cpu,
  mcp: Plug,
  extension: Puzzle,
  approval: ShieldCheck,
  proposal: Send,
  job: Briefcase,
  task: ClipboardList,
  artifact: PackageCheck,
  app: AppWindow,
  asset: Database,
  url: Link2,
};

export interface ResourceChipProps {
  /** The canonical `kind:target` spelling. */
  readonly ref: string;
  readonly size?: "xs" | "sm";
  readonly className?: string;
  /** Hide the icon when the surrounding row already carries one. */
  readonly hideIcon?: boolean;
  /** A row that handles the click itself can show the source as a label, not a nested button. */
  readonly interactive?: boolean;
  /** What history wrote beside the address, used only when the owning domain no longer has a label. */
  readonly fallbackLabel?: string;
}

const PREVIEW_OPEN_DELAY_MS = 250;
const PREVIEW_CLOSE_DELAY_MS = 160;

/**
 * One addressable thing: a domain-resolved label with an in-place summary and explicit actions.
 * Opening a preview keeps the current conversation mounted; navigation happens only after choosing
 * the full-page action. Missing targets remain visible and explain what happened.
 *
 * Hover opens the lightweight summary, click pins it, tap opens it on touch, and keyboard Enter
 * opens it with the actions focusable and Escape closing it.
 */
export function ResourceChip({ ref, size = "xs", className, hideIcon = false, interactive = true, fallbackLabel }: ResourceChipProps): ReactElement {
  const parsed = parseResourceRef(ref);
  // The store and resolver speak the canonical spelling; a caller's whitespace must not miss them.
  const canonical = parsed ? formatResourceRef(parsed) : null;
  const view = useAppStore((state) => state.resourceViews[canonical ?? ref]);
  const isStale = useAppStore((state) => state.staleResourceRefs[canonical ?? ref] === true);
  const loadError = useAppStore((state) => state.resourceErrors[canonical ?? ref]);
  const resolveResources = useAppStore((state) => state.resolveResources);
  const focusResource = useAppStore((state) => state.focusResource);
  const openResourceRef = useAppStore((state) => state.openResourceRef);
  const revealResourceRef = useAppStore((state) => state.revealResourceRef);
  // A relative `file:` is relative to the conversation the person is looking at.
  const cwd = useAppStore(
    (state) => state.threads.find((thread) => thread.id === state.activeThreadId)?.workspacePath ?? null,
  );
  const previewEnabled = Boolean(parsed && interactive);
  const [previewOpen, setPreviewOpen] = useState(false);
  // Which gesture holds the popover open: hover closes when the pointer leaves, a click pins it.
  const hoverOpened = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  useOverlayGuard(previewOpen && previewEnabled);

  useEffect(() => {
    if (canonical && (!view || isStale)) void resolveResources([canonical], cwd);
  }, [canonical, cwd, view, isStale, resolveResources]);

  useEffect(() => {
    if (!previewOpen) return;
    // Escape closes the preview even when hover left the focus on the trigger.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [previewOpen]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const clearTimer = (): void => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };
  const openAfterHover = (): void => {
    clearTimer();
    timer.current = setTimeout(() => {
      hoverOpened.current = true;
      setPreviewOpen(true);
    }, PREVIEW_OPEN_DELAY_MS);
  };
  const closeAfterHover = (): void => {
    clearTimer();
    if (!hoverOpened.current) return;
    timer.current = setTimeout(() => setPreviewOpen(false), PREVIEW_CLOSE_DELAY_MS);
  };
  const setOpen = (open: boolean): void => {
    clearTimer();
    if (!open) hoverOpened.current = false;
    setPreviewOpen(open);
  };
  const handleTriggerClick = (): void => {
    clearTimer();
    // A hover-opened preview is pinned by the first click; a pinned one closes on the next.
    if (previewOpen && hoverOpened.current) {
      hoverOpened.current = false;
      return;
    }
    if (previewOpen) {
      setOpen(false);
      return;
    }
    hoverOpened.current = false;
    setPreviewOpen(true);
  };

  if (!parsed || !canonical) return <span className={className}>{ref}</span>;

  if (parsed.kind === "app" && interactive) {
    return (
      <LightAppInlineCard
        appId={parsed.target}
        fallbackLabel={fallbackLabel}
        canonicalRef={canonical}
        className={className}
      />
    );
  }

  const Icon = ICONS[parsed.kind];
  const label = view?.label ?? fallbackLabel ?? parsed.target;
  const detail = view?.detail;
  const clickable = interactive && Boolean(parsed && canonical);
  const title = view
    ? `${resourceKindLabel(parsed.kind)}：${label}${detail ? `（${detail}）` : ""}`
    : `${resourceKindLabel(parsed.kind)}：${parsed.target}`;

  const content = (
    <>
      {!hideIcon && <Icon className={cn("shrink-0", size === "xs" ? "size-3" : "size-3.5")} />}
      <span className="min-w-0 truncate">{label}</span>
      {detail && size === "sm" && (
        <span className="min-w-0 truncate text-muted-foreground/80">{detail}</span>
      )}
    </>
  );

  const classes = cn(
    "inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left align-[-2px]",
    size === "xs" ? "text-[11.5px] leading-tight" : "text-xs leading-tight",
    clickable
      ? "bg-muted/50 text-foreground/90 transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      : "text-muted-foreground",
    view?.missing && "text-muted-foreground/70",
    className,
  );

  if (!interactive || !previewEnabled) {
    return (
      <span className={classes} title={title} data-resource-ref={canonical}>
        {content}
      </span>
    );
  }

  return (
    <PopoverPrimitive.Root open={previewOpen} onOpenChange={setOpen} modal={false}>
      <PopoverPrimitive.Anchor asChild>
        <button
          ref={anchorRef}
          type="button"
          className={classes}
          title={title}
          data-resource-ref={canonical}
          aria-haspopup="dialog"
          aria-expanded={previewOpen}
          onClick={handleTriggerClick}
          onPointerEnter={openAfterHover}
          onPointerLeave={closeAfterHover}
        >
          {content}
        </button>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          onOpenAutoFocus={(event) => {
            // Hover must not take focus from whatever the person is typing in.
            if (hoverOpened.current) event.preventDefault();
          }}
          onPointerEnter={clearTimer}
          onPointerLeave={closeAfterHover}
          onPointerDownOutside={(event) => {
            // The anchor is not "outside": clicking it pins or closes through handleTriggerClick.
            if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
          }}
          className="z-[90] max-h-[min(60dvh,28rem)] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl outline-none"
        >
          {!view ? (
            loadError ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">读取失败</p>
                <p className="text-xs text-muted-foreground">{loadError}。引用本身没有改动，可以重试。</p>
                <Button size="xs" variant="outline" onClick={() => void resolveResources([canonical], cwd)}>重试</Button>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">正在读取资源…</p>
                <div className="h-1.5 animate-pulse rounded bg-muted" />
              </div>
            )
          ) : view.missing ? (
            <div className="space-y-2">
              <div>
                <p className="text-sm font-semibold">{view.label}</p>
                <p className="mt-1 text-xs text-muted-foreground">{view.detail ?? "资源已不存在，引用仍保留。"}</p>
              </div>
              <div className="flex justify-end border-t border-border pt-2">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setOpen(false);
                    void focusResource(canonical);
                  }}
                >
                  查看管理位置
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p className="truncate text-sm font-semibold">{view.label}</p>
                  <p className="text-[11px] text-muted-foreground">{resourceKindLabel(parsed.kind)}</p>
                  {view.detail && <p className="break-words text-xs leading-relaxed text-muted-foreground">{view.detail}</p>}
                </div>
                {view.badge && <Badge variant={view.badge.tone}>{view.badge.label}</Badge>}
              </div>
              {(view.action || view.route) && (
                <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-2">
                  {view.action && (
                    <Button
                      size="xs"
                      variant={view.route ? "outline" : "default"}
                      onClick={() => {
                        setOpen(false);
                        if (view.action === "reveal") void revealResourceRef(canonical);
                        else void openResourceRef(canonical);
                      }}
                    >
                      {view.action === "external"
                        ? "在浏览器打开"
                        : view.action === "reveal"
                          ? "在 Finder 中显示"
                          : "预览内容"}
                    </Button>
                  )}
                  {view.route && (
                    <Button
                      size="xs"
                      onClick={() => {
                        setOpen(false);
                        if (parsed.kind === "job" && parsed.target) {
                          useAppStore.getState().openJobRuntime(parsed.target);
                          return;
                        }
                        void focusResource(canonical);
                      }}
                    >
                      {parsed.kind === "job" ? "查看实时进度" : "打开完整页面"}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          <PopoverPrimitive.Arrow className="fill-popover" />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
