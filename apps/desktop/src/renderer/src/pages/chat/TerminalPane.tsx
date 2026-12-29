import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Eraser,
  Keyboard,
  Loader2,
  MessageSquareQuote,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { TerminalOwnerKind } from "@shared/ipc";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";

export interface TerminalPaneProps {
  readonly sessionId: string;
  readonly title?: string;
  readonly owner?: TerminalOwnerKind;
  readonly sandboxed?: boolean;
  readonly onRestart?: () => Promise<void>;
  readonly onQuoteOutput?: (cleanText: string) => void;
  readonly onClose?: () => void;
}

/**
 * Full 16-color ANSI palettes, one per app theme, aligned with the zinc/blue token identity in
 * tokens.css. Background stays transparent so the pane surface comes from `--surface-recessed`.
 */
const LIGHT_TERMINAL_THEME: ITheme = {
  background: "#00000000",
  foreground: "#27272a",
  cursor: "#27272a",
  cursorAccent: "#f4f4f9",
  selectionBackground: "rgba(37, 99, 235, 0.18)",
  black: "#3f3f46",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0e7490",
  white: "#d4d4d8",
  brightBlack: "#71717a",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#fafafa",
};

const DARK_TERMINAL_THEME: ITheme = {
  background: "#00000000",
  foreground: "#e4e4e7",
  cursor: "#e4e4e7",
  cursorAccent: "#111114",
  selectionBackground: "rgba(96, 165, 250, 0.25)",
  black: "#52525b",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#fbbf24",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e4e4e7",
  brightBlack: "#a1a1aa",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#fafafa",
};

function isAppLightTheme(): boolean {
  return document.documentElement.dataset.theme === "light";
}

function currentTerminalTheme(): ITheme {
  return isAppLightTheme() ? LIGHT_TERMINAL_THEME : DARK_TERMINAL_THEME;
}

function currentContrastFloor(): number {
  return isAppLightTheme() ? 4.5 : 1;
}

export function TerminalPane({
  sessionId,
  owner = "user",
  sandboxed = false,
  onRestart,
  onQuoteOutput,
  onClose,
}: TerminalPaneProps): ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exitedCode, setExitedCode] = useState<number | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [agentInteractive, setAgentInteractive] = useState(false);
  const agentInteractiveRef = useRef(false);
  agentInteractiveRef.current = agentInteractive;
  const isAgentTerminal = owner === "agent";

  useEffect(() => {
    const container = hostRef.current;
    const api = getJinnApi();
    if (!container || !api) return;

    setExitedCode(null);
    setLoadError(null);
    setLoading(true);
    setAgentInteractive(false);

    const term = new XTerm({
      allowTransparency: true,
      cursorBlink: !isAgentTerminal,
      cursorStyle: "bar",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 12,
      fontWeightBold: 600,
      lineHeight: 1.2,
      minimumContrastRatio: currentContrastFloor(),
      scrollback: 10000,
      theme: currentTerminalTheme(),
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);
    termRef.current = term;
    searchAddonRef.current = searchAddon;

    let disposed = false;
    let hydrated = false;
    let lastCols = 0;
    let lastRows = 0;
    const queued: Array<{ readonly type: "data"; readonly data: string } | { readonly type: "exit"; readonly exitCode: number | null }> = [];

    const syncFit = (): void => {
      if (disposed || container.clientWidth < 30 || container.clientHeight < 30) return;
      try {
        fitAddon.fit();
        if (!isAgentTerminal && (term.cols !== lastCols || term.rows !== lastRows)) {
          lastCols = term.cols;
          lastRows = term.rows;
          void api.terminal.resize(sessionId, term.cols, term.rows);
        }
      } catch {
        // Ignore transient zero-size layout frames
      }
    };

    const rafId = requestAnimationFrame(syncFit);

    const dataDisposable = term.onData((data) => {
      if (isAgentTerminal && !agentInteractiveRef.current) return;
      void api.terminal.write(sessionId, data);
    });

    const unsubEvent = api.terminal.onEvent((event) => {
      if (event.type === "created" || event.sessionId !== sessionId || disposed) return;
      if (!hydrated) {
        if (event.type === "data") queued.push({ type: "data", data: event.data });
        else if (event.type === "exit") queued.push({ type: "exit", exitCode: event.exitCode });
        return;
      }
      if (event.type === "data") {
        term.write(event.data);
      } else if (event.type === "exit") {
        setExitedCode(event.exitCode ?? 0);
        term.write(`\r\n\x1b[90m[进程已退出，退出码 ${event.exitCode ?? 0}]\x1b[0m\r\n`);
      }
    });

    void Promise.all([api.terminal.getSnapshot(sessionId), api.terminal.list().catch(() => [])])
      .then(([snapshot, list]) => {
        if (disposed) return;
        hydrated = true;
        if (snapshot) term.write(snapshot);
        const info = list.find((item) => item.id === sessionId);
        let sawExit = false;
        for (const ev of queued.splice(0)) {
          if (ev.type === "data") term.write(ev.data);
          else if (ev.type === "exit") {
            sawExit = true;
            setExitedCode(ev.exitCode ?? 0);
            term.write(`\r\n\x1b[90m[进程已退出，退出码 ${ev.exitCode ?? 0}]\x1b[0m\r\n`);
          }
        }
        if (!sawExit && info && info.status === "exited") setExitedCode(info.exitCode ?? 0);
        setLoading(false);
        syncFit();
        if (!isAgentTerminal) term.focus();
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setLoading(false);
        setLoadError(error instanceof Error ? error.message : "无法连接到终端会话");
      });

    const resizeObserver = new ResizeObserver(() => syncFit());
    resizeObserver.observe(container);

    const themeObserver = new MutationObserver(() => {
      term.options.theme = currentTerminalTheme();
      term.options.minimumContrastRatio = currentContrastFloor();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });

    return () => {
      disposed = true;
      termRef.current = null;
      searchAddonRef.current = null;
      cancelAnimationFrame(rafId);
      themeObserver.disconnect();
      resizeObserver.disconnect();
      unsubEvent();
      dataDisposable.dispose();
      term.dispose();
    };
  }, [sessionId, reloadNonce, isAgentTerminal]);

  const handleQuote = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !onQuoteOutput) return;
    setQuoting(true);
    try {
      const clean = await api.terminal.getCleanTail(sessionId, 60);
      onQuoteOutput(clean);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "读取终端输出失败，请稍后重试；终端状态未受影响。");
    } finally {
      setQuoting(false);
    }
  };

  const handleInterrupt = (): void => {
    void getJinnApi()?.terminal.write(sessionId, "\x03");
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Compact Terminal Collaboration Toolbar (tokens-only, symmetric with BrowserToolbar) */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-card/85 px-2.5 text-[11px] text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          {isAgentTerminal || sandboxed ? (
            <>
              <ShieldCheck className="size-3.5 shrink-0 text-primary" />
              <span className="truncate font-medium text-foreground">Agent 托管 · {sandboxed ? "沙箱受控" : "完全访问"}</span>
            </>
          ) : (
            <>
              <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">本机终端 · 仅你可见</span>
            </>
          )}
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              exitedCode === null ? "bg-primary" : exitedCode === 0 ? "bg-muted-foreground/50" : "bg-destructive",
            )}
          />
        </span>

        <div className="flex shrink-0 items-center gap-1">
          {isAgentTerminal && exitedCode === null && (
            <>
              <Button
                size="xs"
                variant={agentInteractive ? "secondary" : "ghost"}
                title={agentInteractive ? "已允许键盘输入，点击切回只读观察" : "当前只读防误触，点击允许向 Agent 终端输入"}
                onClick={() => {
                  const next = !agentInteractive;
                  setAgentInteractive(next);
                  if (next) termRef.current?.focus();
                }}
                className="h-6 gap-1 px-1.5 text-[11px]"
              >
                <Keyboard className="size-3" />
                {agentInteractive ? "输入中" : "只读"}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                title="发送 Ctrl+C 中断当前进程"
                onClick={handleInterrupt}
                className="h-6 gap-1 px-1.5 text-[11px] text-destructive hover:text-destructive"
              >
                <Square className="size-2.5 fill-current" />
                停止
              </Button>
            </>
          )}
          {onQuoteOutput && (
            <Button
              size="xs"
              variant="ghost"
              disabled={quoting}
              title="把终端最近输出（已自动去除控制字符）带入对话输入框"
              onClick={() => void handleQuote()}
              className="h-6 gap-1 px-1.5 text-[11px]"
            >
              <MessageSquareQuote className="size-3" />
              引用输出
            </Button>
          )}
          <Button
            size="icon-xs"
            variant={searchOpen ? "secondary" : "ghost"}
            aria-label="搜索终端输出"
            title="搜索输出"
            onClick={() => {
              const next = !searchOpen;
              setSearchOpen(next);
              if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
            }}
          >
            <Search className="size-3" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="清屏"
            title="清屏"
            onClick={() => termRef.current?.clear()}
          >
            <Eraser className="size-3" />
          </Button>
        </div>
      </div>

      {/* Inline Search Bar powered by @xterm/addon-search */}
      {searchOpen && (
        <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-surface-recessed px-2.5">
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => {
              const q = e.target.value;
              setSearchQuery(q);
              if (q) searchAddonRef.current?.findNext(q);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (e.shiftKey) searchAddonRef.current?.findPrevious(searchQuery);
                else searchAddonRef.current?.findNext(searchQuery);
              }
              if (e.key === "Escape") setSearchOpen(false);
            }}
            placeholder="在终端输出中查找…"
            className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="上一处"
            onClick={() => searchQuery && searchAddonRef.current?.findPrevious(searchQuery)}
          >
            <ChevronUp className="size-3" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="下一处"
            onClick={() => searchQuery && searchAddonRef.current?.findNext(searchQuery)}
          >
            <ChevronDown className="size-3" />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label="关闭搜索" onClick={() => setSearchOpen(false)}>
            <X className="size-3" />
          </Button>
        </div>
      )}

      {/* Padding lives on .xterm itself so FitAddon measures it correctly */}
      <div
        ref={hostRef}
        className="min-h-0 flex-1 overflow-hidden bg-surface-recessed [&_.xterm]:px-3 [&_.xterm]:py-2"
      />

      {/* Loading state overlay */}
      {loading && !loadError && (
        <div className="pointer-events-none absolute inset-x-0 top-12 flex justify-center">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card/95 px-2.5 py-1 text-[11px] text-muted-foreground shadow-sm">
            <Loader2 className="size-3 animate-spin text-primary" />
            正在连接终端画面…
          </div>
        </div>
      )}

      {/* 3-Part Error State */}
      {loadError && (
        <div className="absolute inset-0 flex items-center justify-center bg-surface-recessed/95 p-6">
          <div className="flex max-w-xs flex-col items-center gap-2.5 rounded-xl border border-destructive/30 bg-card p-4 text-center">
            <AlertTriangle className="size-5 text-destructive" />
            <p className="text-xs font-medium text-foreground">终端画面连接失败</p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">{loadError}</p>
            <p className="text-[11px] text-muted-foreground">你的项目文件与对话记录未受影响。</p>
            <div className="flex items-center gap-2">
              <Button size="xs" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
                <RotateCcw className="size-3" />
                重新连接
              </Button>
              {!isAgentTerminal && onRestart && (
                <Button size="xs" variant="default" onClick={() => void onRestart()}>
                  重启终端
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Exited state surfaces as an in-pane action capsule */}
      {exitedCode !== null && !loadError && (
        <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-xs shadow-raised">
          <span
            aria-hidden
            className={cn(
              "size-1.5 rounded-full",
              exitedCode === 0 ? "bg-muted-foreground/50" : "bg-destructive",
            )}
          />
          <span className="text-muted-foreground">{`进程已退出 (${exitedCode})`}</span>
          {!isAgentTerminal && onRestart && (
            <Button
              size="xs"
              variant="ghost"
              disabled={restarting}
              onClick={async () => {
                setRestarting(true);
                try {
                  await onRestart();
                } finally {
                  setRestarting(false);
                }
              }}
            >
              <RotateCcw className="size-3" />
              重启终端
            </Button>
          )}
          {isAgentTerminal && onClose && (
            <Button size="xs" variant="ghost" onClick={onClose}>
              关闭标签
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
