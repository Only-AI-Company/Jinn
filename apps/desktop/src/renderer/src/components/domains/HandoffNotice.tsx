import { ArrowRight, Hand } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";

/**
 * The agent's "please sign in / verify" request, as a card in the corner of the window for when the person
 * is not on the conversation that asked. That conversation shows the same request as a card with the page
 * beside it; this one only leads there, or ends the wait. It never covers anything and never stops anything.
 */
export function HandoffNotice(): ReactElement | null {
  const handoffNotices = useAppStore((s) => s.handoffNotices);
  const fallbackNotice = useAppStore((s) => s.handoffNotice);
  const page = useAppStore((s) => s.page);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const setPage = useAppStore((s) => s.setPage);
  const setActiveThread = useAppStore((s) => s.setActiveThread);
  const declineHandoff = useAppStore((s) => s.declineHandoff);
  const chromeRuntime = useAppStore((s) => s.browserState.runtime === "chrome-profile");
  const agentName = useAgentName();
  const [busy, setBusy] = useState(false);

  const notices = Object.values(handoffNotices);
  const handoffNotice =
    notices.find((notice) => !(page === "chat" && activeThreadId === notice.threadId)) ??
    (notices.length === 0 && fallbackNotice && !(page === "chat" && activeThreadId === fallbackNotice.threadId)
      ? fallbackNotice
      : null);
  if (!handoffNotice) return null;

  const go = (): void => {
    setActiveThread(handoffNotice.threadId);
    setPage("chat");
  };

  const decline = async (): Promise<void> => {
    setBusy(true);
    try {
      await declineHandoff(handoffNotice.threadId);
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。请求还在，可重试。` : "没能结束等待，请重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={chromeRuntime ? "需要你在独立 Chrome 窗口里处理" : "需要你在内置浏览器里处理"}
      className="pointer-events-auto flex flex-col gap-3 rounded-2xl border border-primary/40 bg-card p-4 shadow-raised"
    >
      <div className="flex items-start gap-2.5">
        <Hand className="mt-0.5 size-4 shrink-0 text-primary" />
        <div className="min-w-0 space-y-0.5">
          <div className="text-[13px] font-semibold">
            {agentName} 需要你在{chromeRuntime ? "独立 Chrome 登录窗口" : "内置浏览器"}里处理一件事
          </div>
          <p className="truncate text-xs text-muted-foreground">{handoffNotice.reason}</p>
          <p className="text-[11px] text-muted-foreground">{agentName} 在等这件事，最多 10 分钟，等你时不会往下做。</p>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void decline()}>
          这次不处理
        </Button>
        <Button size="sm" variant="default" disabled={busy} onClick={go} className="gap-1">
          去处理
          <ArrowRight className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
