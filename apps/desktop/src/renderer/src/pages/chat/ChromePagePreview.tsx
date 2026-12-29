import { useEffect, useRef, useState, type ReactElement, type MouseEvent, type WheelEvent } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import type { BrowserManualInput, BrowserPreviewFrame } from "@shared/ipc";
import { getJinnApi } from "@/lib/bridge";

interface Props {
  readonly profileId: string;
  readonly tabId: string;
  readonly interactive: boolean;
  readonly suspended?: boolean;
}

/** Visible-only, one in-flight capture at a time. Images stay in memory and never reach the model. */
export function ChromePagePreview({ profileId, tabId, interactive, suspended }: Props): ReactElement {
  const [frame, setFrame] = useState<BrowserPreviewFrame | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const lastWheel = useRef(0);
  useEffect(() => {
    setFrame(null);
    setError(null);
    setInputError(null);
    setStale(false);
    if (suspended) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const poll = async (): Promise<void> => {
      if (cancelled) return;
      if (!document.hidden) {
        try {
          const api = getJinnApi();
          if (!api) throw new Error("浏览器连接不可用");
          const next = await api.browser.getPreview(profileId, tabId);
          failures = 0;
          if (!cancelled) {
            if (next) { setFrame(next); setError(null); setStale(false); }
            else setStale(true);
          }
        } catch (cause) {
          failures += 1;
          if (!cancelled) {
            setStale(true);
            setError(cause instanceof Error ? cause.message : "暂时无法获取浏览器画面");
          }
        }
      }
      if (!cancelled) timer = setTimeout(() => void poll(), document.hidden ? 1000 : Math.min(4000, 350 * 2 ** Math.min(failures, 4)));
    };
    void poll();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [profileId, tabId, suspended]);

  const send = (input: BrowserManualInput): void => {
    if (!interactive || suspended || stale || !frame) return;
    const api = getJinnApi();
    if (!api) return;
    void api.browser.sendManualInput(profileId, tabId, input).then(
      () => setInputError(null),
      (cause: unknown) => setInputError(cause instanceof Error ? cause.message : "输入没有完成"),
    );
  };
  const point = (event: MouseEvent<HTMLImageElement> | WheelEvent<HTMLImageElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  };

  return (
    <div
      ref={surface}
      tabIndex={interactive && !suspended ? 0 : -1}
      aria-label={interactive ? "已接管浏览器，点击页面后可输入或滚动" : "浏览器实时预览"}
      className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-surface-recessed outline-none focus-visible:ring-1 focus-visible:ring-primary"
      onKeyDown={(event) => {
        if (!interactive || event.nativeEvent.isComposing || event.key === "Process") return;
        if (event.key === "Meta" || event.key === "Control" || event.key === "Shift" || event.key === "Alt") return;
        // Native paste is handled by onPaste; don't send the shortcut twice.
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
        event.preventDefault();
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          send({ type: "text", text: event.key });
        } else {
          send({ type: "key", key: event.key, code: event.code, keyCode: event.keyCode,
            modifiers: (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0) });
        }
      }}
      onPaste={(event) => {
        if (!interactive) return;
        event.preventDefault();
        send({ type: "text", text: event.clipboardData.getData("text/plain") });
      }}
    >
      {frame && !suspended ? (
        <img
          src={frame.dataUrl}
          alt="当前 Chrome 页面"
          draggable={false}
          className={`max-h-full max-w-full w-auto h-auto select-none ${interactive ? "cursor-default" : "pointer-events-none"}`}
          onClick={(event) => {
            if (!interactive) return;
            surface.current?.focus();
            send({ type: "click", ...point(event), clickCount: Math.min(event.detail, 2) });
          }}
          onContextMenu={(event) => {
            if (!interactive) return;
            event.preventDefault();
            surface.current?.focus();
            send({ type: "click", ...point(event), button: "right" });
          }}
          onWheel={(event) => {
            if (!interactive) return;
            const now = Date.now();
            if (now - lastWheel.current < 45) return;
            lastWheel.current = now;
            const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1;
            send({ type: "wheel", ...point(event), deltaX: event.deltaX * scale, deltaY: event.deltaY * scale });
          }}
        />
      ) : (
        <div className="flex flex-col items-center gap-2 p-5 text-center text-xs text-muted-foreground">
          {error ? <AlertTriangle className="size-5 text-warning" /> : <Loader2 className="size-5 animate-spin" />}
          <span>{suspended ? "预览已暂停" : error ? `页面预览暂不可用：${error}，正在重试` : "正在获取页面画面…"}</span>
        </div>
      )}
      {frame && stale && !suspended && <div role="status" className="absolute top-2 left-2 right-2 rounded bg-card/95 p-2 text-xs text-muted-foreground">{error ? "画面暂未更新：" + error : "页面操作进行中，显示上一帧"} · 等待新画面后再操作</div>}
      {inputError && <div role="alert" className="absolute bottom-2 left-2 right-2 rounded border border-destructive/30 bg-card p-2 text-xs text-destructive">{inputError}</div>}
    </div>
  );
}
