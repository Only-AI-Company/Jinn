import { ArrowUpLeft, Loader2, MessagesSquare, Send, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import type { SideChatCard } from "@shared/sideChat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MarkdownContent } from "@/components/ui/markdown-content";
import { getJinnApi } from "@/lib/bridge";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

export interface PendingSideExplain {
  readonly quote: string;
  readonly contextSnippet: string;
}

export interface SideChatDrawerProps {
  readonly threadId: string;
  readonly pendingExplain: PendingSideExplain | null;
  readonly onPendingConsumed: () => void;
  readonly onCountChange: (count: number) => void;
  readonly onBringToMain: (text: string) => void;
  readonly onClose: () => void;
}

const DEFAULT_EXPLAIN_PROMPT = "请简洁解释这段内容，并补充关键背景或注意点。";

export function SideChatDrawer({
  threadId,
  pendingExplain,
  onPendingConsumed,
  onCountChange,
  onBringToMain,
  onClose,
}: SideChatDrawerProps): ReactElement {
  const [cards, setCards] = useState<readonly SideChatCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [needsRestart, setNeedsRestart] = useState(false);
  const [askingCardId, setAskingCardId] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [draftByCard, setDraftByCard] = useState<Readonly<Record<string, string>>>({});
  const listEndRef = useRef<HTMLDivElement>(null);
  const activeModel = useAppStore((s) => s.config?.activeModel ?? undefined);

  useOverlayGuard(true);

  const loadCards = useCallback(async (): Promise<void> => {
    const sideChat = getJinnApi()?.sideChat;
    if (!sideChat || typeof sideChat.list !== "function") {
      setNeedsRestart(true);
      setLoading(false);
      return;
    }
    setNeedsRestart(false);
    setLoading(true);
    try {
      const list = await sideChat.list(threadId);
      setCards(list);
      onCountChange(list.length);
    } catch (err) {
      toast.error(err instanceof Error ? `读取记录失败：${err.message}` : "读取记录失败");
    } finally {
      setLoading(false);
    }
  }, [threadId, onCountChange]);

  useEffect(() => {
    void loadCards();
  }, [loadCards]);

  useEffect(() => {
    if (!pendingExplain) return;
    const { quote, contextSnippet } = pendingExplain;
    onPendingConsumed();
    const sideChat = getJinnApi()?.sideChat;
    if (!sideChat || typeof sideChat.ask !== "function") {
      setNeedsRestart(true);
      return;
    }
    setCreatingNew(true);
    void sideChat
      .ask({
        threadId,
        quote,
        contextSnippet,
        question: DEFAULT_EXPLAIN_PROMPT,
        model: activeModel,
      })
      .then((card) => {
        setCards((prev) => {
          const next = [...prev, card];
          onCountChange(next.length);
          return next;
        });
        setTimeout(() => listEndRef.current?.scrollIntoView({ behavior: "smooth" }), 40);
      })
      .catch((err) => {
        toast.error(err instanceof Error ? `解释失败：${err.message}` : "解释失败");
      })
      .finally(() => setCreatingNew(false));
  }, [pendingExplain, onPendingConsumed, threadId, activeModel, onCountChange]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const askFollowUp = async (card: SideChatCard): Promise<void> => {
    const question = (draftByCard[card.id] ?? "").trim();
    const sideChat = getJinnApi()?.sideChat;
    if (!question || !sideChat || typeof sideChat.ask !== "function" || askingCardId) return;
    setAskingCardId(card.id);
    setDraftByCard((prev) => ({ ...prev, [card.id]: "" }));
    try {
      const updated = await sideChat.ask({
        threadId,
        cardId: card.id,
        quote: card.quote,
        contextSnippet: card.contextSnippet,
        question,
        model: activeModel,
      });
      setCards((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    } catch (err) {
      toast.error(err instanceof Error ? `追问失败：${err.message}` : "追问失败");
      setDraftByCard((prev) => ({ ...prev, [card.id]: question }));
    } finally {
      setAskingCardId(null);
    }
  };

  const removeCard = async (cardId: string): Promise<void> => {
    const sideChat = getJinnApi()?.sideChat;
    if (!sideChat || typeof sideChat.removeCard !== "function") return;
    try {
      const next = await sideChat.removeCard(threadId, cardId);
      setCards(next);
      onCountChange(next.length);
    } catch (err) {
      toast.error(err instanceof Error ? `删除失败：${err.message}` : "删除失败");
    }
  };

  const clearAll = async (): Promise<void> => {
    const sideChat = getJinnApi()?.sideChat;
    if (!sideChat || typeof sideChat.clear !== "function" || cards.length === 0) return;
    try {
      await sideChat.clear(threadId);
      setCards([]);
      onCountChange(0);
    } catch (err) {
      toast.error(err instanceof Error ? `清空失败：${err.message}` : "清空失败");
    }
  };

  return createPortal(
    <aside
      aria-label="支线对话"
      className="fixed top-11 right-0 bottom-0 z-[125] flex w-[380px] max-w-[92vw] flex-col border-l border-border bg-card shadow-raised"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <MessagesSquare className="size-3.5 text-muted-foreground" />
          <span>支线对话</span>
          {cards.length > 0 && <span className="text-muted-foreground">({cards.length})</span>}
        </div>
        <div className="flex items-center gap-1">
          {cards.length > 0 && (
            <Button size="xs" variant="ghost" className="h-6 px-2 text-[11px] text-muted-foreground" onClick={() => void clearAll()}>
              清空
            </Button>
          )}
          <Button size="icon-sm" variant="ghost" aria-label="关闭支线对话" className="size-6" onClick={onClose}>
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {loading ? (
          <div className="py-12 text-center text-xs text-muted-foreground">正在读取记录…</div>
        ) : needsRestart ? (
          <div className="rounded-xl border border-warning/35 bg-warning/5 p-3 text-xs leading-relaxed text-muted-foreground">
            当前桌面端运行的是旧主进程，尚未加载新接口。完全退出并重新启动桌面端即可使用。
          </div>
        ) : cards.length === 0 && !creatingNew ? (
          <div className="py-12 text-center text-xs leading-relaxed text-muted-foreground">
            在主对话中选中任意文字并点击「解释」，
            <br />
            独立卡片会保存在当前会话的伴生文件中，不污染主上下文。
          </div>
        ) : null}

        {cards.map((card) => {
          const latestAssistant = [...card.turns].reverse().find((t) => t.role === "assistant");
          const isBusy = askingCardId === card.id;
          return (
            <div key={card.id} className="flex flex-col gap-2 rounded-xl border border-border bg-background/60 p-3">
              <div className="flex items-start justify-between gap-2">
                <blockquote className="line-clamp-3 border-l-2 border-primary/50 pl-2 text-[11.5px] text-muted-foreground">
                  {card.quote}
                </blockquote>
                <button
                  type="button"
                  title="删除此解释卡片"
                  onClick={() => void removeCard(card.id)}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
                >
                  <Trash2 className="size-3" />
                </button>
              </div>

              <div className="space-y-2">
                {card.turns.map((turn, idx) =>
                  turn.role === "user" ? (
                    idx === 0 && turn.text === DEFAULT_EXPLAIN_PROMPT ? null : (
                      <div key={turn.id} className="rounded-lg bg-accent/60 px-2.5 py-1.5 text-xs">
                        {turn.text}
                      </div>
                    )
                  ) : (
                    <div key={turn.id} className="text-xs leading-relaxed">
                      <MarkdownContent content={turn.text} className="text-[12.5px]" />
                    </div>
                  ),
                )}
                {isBusy && (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="size-3 animate-spin" />
                    <span>正在思考…</span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5 pt-1">
                <Input
                  value={draftByCard[card.id] ?? ""}
                  onChange={(e) => setDraftByCard((prev) => ({ ...prev, [card.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void askFollowUp(card);
                    }
                  }}
                  placeholder="继续追问这张卡片…"
                  disabled={isBusy}
                  className="h-7 flex-1 text-xs"
                />
                <Button
                  size="icon-sm"
                  variant="secondary"
                  disabled={isBusy || !(draftByCard[card.id] ?? "").trim()}
                  onClick={() => void askFollowUp(card)}
                  aria-label="发送旁白追问"
                  className="size-7 shrink-0"
                >
                  <Send className="size-3" />
                </Button>
              </div>

              {latestAssistant && (
                <div className="flex justify-end">
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() =>
                      onBringToMain(
                        `结合刚才的解释结论继续：\n> ${card.quote.slice(0, 120)}\n\n${latestAssistant.text.slice(0, 600)}`,
                      )
                    }
                  >
                    <ArrowUpLeft className="size-3" />
                    带回主对话
                  </Button>
                </div>
              )}
            </div>
          );
        })}

        {creatingNew && (
          <div className="flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 p-3 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span>正在生成解释…</span>
          </div>
        )}
        <div ref={listEndRef} />
      </div>
    </aside>,
    document.body,
  );
}
