import { ExternalLink, Hand, Play, Sparkles } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserAgentStatus } from "@shared/ipc";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { useAgentName } from "@/lib/useAgentName";

export interface BrowserControlRailProps {
  readonly tabId: string;
  readonly profileId?: string;
  readonly agentStatus: BrowserAgentStatus | undefined;
  readonly chromeRuntime?: boolean;
  readonly inlineControl?: boolean;
}

/**
 * Live browser control bar above the Workbench page. Three actions, one meaning each:
 * 「我来操作」 pauses the agent and leaves the page where it is; 「放大到独立大窗」 only shows the page in a
 * standalone window; 「交给 <agent> 继续」 hands control back at once.
 */
export function BrowserControlRail({ tabId, profileId, agentStatus, chromeRuntime = false, inlineControl = false }: BrowserControlRailProps): ReactElement | null {
  const agentName = useAgentName();
  const controlTarget = chromeRuntime && profileId ? profileId : tabId;
  const [busy, setBusy] = useState(false);
  if (!agentStatus || agentStatus.mode === "idle") return null;

  const isActing = agentStatus.mode === "acting";
  const isHandoff = agentStatus.mode === "handoff";

  const run = async (action: () => Promise<unknown> | undefined, failure: string): Promise<void> => {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。${failure}` : failure);
    } finally {
      setBusy(false);
    }
  };

  if (isActing) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label={`${agentName} 的浏览器操作状态`}
        className="flex items-center justify-between gap-2 border-b border-primary/35 bg-primary/5 px-3 py-1.5"
      >
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="size-2 shrink-0 animate-pulse rounded-full bg-primary motion-reduce:animate-none" />
          <Sparkles className="size-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">
            {agentName} 正在{chromeRuntime ? "独立 Chrome" : "内置浏览器"}操作{agentStatus.actionLabel ? ` · ${agentStatus.actionLabel}` : ""}
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => void run(() => getJinnApi()?.browser.takeOver(tabId), "没能暂停，请重试；当前网页不受影响。")}
          className="h-6 shrink-0 gap-1 px-2 text-[11px]"
        >
          <Hand className="size-3" />
          我来操作
        </Button>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="浏览器接管控制"
      className="flex items-center justify-between gap-2 border-b border-warning/40 bg-warning/8 px-3 py-1.5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-xs">
        <Hand className="size-3.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1 overflow-hidden">
          <div className="truncate font-medium text-foreground">
            {isHandoff
              ? chromeRuntime
                ? `请在已打开的独立 Chrome 登录窗口完成登录或验证，完成后交给 ${agentName} 继续`
                : `请在下方内置浏览器完成登录或验证，完成后交给 ${agentName} 继续`
              : chromeRuntime && !inlineControl
                ? `已暂停 ${agentName}，请在独立 Chrome 窗口中操作`
                : `已暂停 ${agentName}，你可以直接操作这个页面`}
          </div>
          {agentStatus.reason && (
            <div title={agentStatus.reason} className="truncate text-[11px] text-muted-foreground">
              {agentStatus.reason}
            </div>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isHandoff && !chromeRuntime && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => getJinnApi()?.browser.popOut(controlTarget), "页面仍在下方，可直接操作。")}
            className="h-6 gap-1 px-2 text-[11px]"
          >
            <ExternalLink className="size-3" />
            放大到独立大窗
          </Button>
        )}
        <Button
          size="xs"
          variant="default"
          disabled={busy}
          onClick={() => void run(() => getJinnApi()?.browser.handBack(controlTarget), `${agentName} 仍在暂停，可重试。`)}
          className="h-6 gap-1 px-2.5 text-[11px]"
        >
          <Play className="size-3" />
          交给 {agentName} 继续
        </Button>
      </div>
    </div>
  );
}
