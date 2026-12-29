import { Copy, CornerDownRight, MessagesSquare } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { useOverlayGuard } from "@/store/overlayRegistry";

export interface SelectionActionBarProps {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly onExplain: (quote: string, contextSnippet: string) => void;
  readonly onQuoteToInput: (quote: string) => void;
}

interface SelectionState {
  readonly text: string;
  readonly contextSnippet: string;
  readonly left: number;
  readonly top: number;
}

const EDGE = 12;
const BAR_WIDTH = 228;

function extractMessageContext(node: Node | null): string {
  const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  const body = el?.closest<HTMLElement>("[data-message-body='true']");
  return (body?.innerText ?? "").trim().slice(0, 1500);
}

export function SelectionActionBar({
  containerRef,
  onExplain,
  onQuoteToInput,
}: SelectionActionBarProps): ReactElement | null {
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useOverlayGuard(selection !== null);

  const dismiss = useCallback((): void => setSelection(null), []);

  const readSelection = useCallback((): void => {
    const container = containerRef.current;
    if (!container) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      setSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      setSelection(null);
      return;
    }
    const ancestorEl =
      range.commonAncestorContainer instanceof HTMLElement
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
    if (ancestorEl?.closest("input, textarea, button")) {
      setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelection(null);
      return;
    }
    const left = Math.max(EDGE, Math.min(rect.left + rect.width / 2 - BAR_WIDTH / 2, window.innerWidth - EDGE - BAR_WIDTH));
    const top = rect.top > 56 ? rect.top - 42 : rect.bottom + 8;
    setSelection({
      text: text.slice(0, 2000),
      contextSnippet: extractMessageContext(range.commonAncestorContainer),
      left,
      top,
    });
  }, [containerRef]);

  useEffect(() => {
    const onMouseUp = (event: MouseEvent): void => {
      if (barRef.current?.contains(event.target as Node | null)) return;
      requestAnimationFrame(readSelection);
    };
    const onMouseDown = (event: MouseEvent): void => {
      if (barRef.current?.contains(event.target as Node | null)) return;
      setSelection(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setSelection(null);
    };
    const scrollEl = containerRef.current;
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    scrollEl?.addEventListener("scroll", dismiss, { passive: true });
    return () => {
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      scrollEl?.removeEventListener("scroll", dismiss);
    };
  }, [containerRef, readSelection, dismiss]);

  if (!selection) return null;

  const clearAndRun = (fn: () => void): void => {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    fn();
  };

  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label="选中文本快捷操作"
      style={{ left: selection.left, top: selection.top }}
      className="fixed z-[135] flex items-center gap-0.5 rounded-full border border-border bg-popover px-1.5 py-1 text-xs text-popover-foreground shadow-raised"
    >
      <button
        type="button"
        onClick={() => clearAndRun(() => onExplain(selection.text, selection.contextSnippet))}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium hover:bg-accent"
      >
        <MessagesSquare className="size-3 text-muted-foreground" />
        <span>解释</span>
      </button>
      <button
        type="button"
        onClick={() => clearAndRun(() => onQuoteToInput(selection.text))}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium hover:bg-accent"
      >
        <CornerDownRight className="size-3 text-muted-foreground" />
        <span>引用追问</span>
      </button>
      <button
        type="button"
        onClick={() =>
          clearAndRun(() => {
            void navigator.clipboard.writeText(selection.text).then(
              () => toast.success("已复制选中内容"),
              () => toast.error("复制失败"),
            );
          })
        }
        className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        title="复制选中文本"
      >
        <Copy className="size-3" />
      </button>
    </div>,
    document.body,
  );
}
