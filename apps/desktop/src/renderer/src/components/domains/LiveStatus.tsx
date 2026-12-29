import { useEffect, useState, type ReactElement } from "react";
import { AiStatus } from "@/components/ui/ai-status";
import { formatToolLabel } from "@/lib/labels";
import type { TurnActivity } from "@/store/chatEventReducer";
import { useAppStore } from "@/store/useAppStore";

/** After this many seconds without a first token, say so — silence is what makes a long turn look stuck. */
const SLOW_RESPONSE_AFTER_SECONDS = 15;
/** After this many seconds on one tool call, show a gentle hint so long commands never feel frozen. */
const SLOW_TOOL_AFTER_SECONDS = 30;
/** Hide 0-2s tool timings so fast tool calls stay quiet. */
const TOOL_CLOCK_MIN_SECONDS = 3;

function secondsSince(since: number, now: number): number {
  return Math.max(0, Math.floor((now - since) / 1000));
}

/**
 * What is happening. It changes only when the phase changes, so it is the part a screen reader announces.
 */
function phaseName(activity: TurnActivity | undefined, waitingForApproval: boolean, now: number): string {
  if (waitingForApproval) return "等待你的确认";
  if (!activity) return "正在准备";
  switch (activity.phase) {
    case "waiting_model": {
      const seconds = secondsSince(activity.at, now);
      // The count sits inside the sentence, so it cannot read as part of the advice that follows.
      return seconds >= SLOW_RESPONSE_AFTER_SECONDS
        ? `模型已经 ${seconds} 秒没有回应，可以继续输入插话，或点「停止」`
        : "正在等待模型回应";
    }
    case "retrying":
      return "连接中断，正在自动重试";
    case "thinking":
      return "正在思考";
    case "writing":
      return "正在回复";
    case "running_tool": {
      const label = activity.toolName ? formatToolLabel(activity.toolName) : "执行工具";
      const seconds = secondsSince(activity.at, now);
      return seconds >= SLOW_TOOL_AFTER_SECONDS
        ? `正在${label}（已耗时 ${seconds} 秒，可继续输入插话，或点「停止」）`
        : `正在${label}`;
    }
  }
}

/** How long the current phase has been going, and how much it has produced. It changes every second on its own. */
function elapsedNote(activity: TurnActivity | undefined, now: number): string | undefined {
  if (!activity) return undefined;
  const seconds = secondsSince(activity.at, now);
  if (activity.phase === "waiting_model") return seconds >= SLOW_RESPONSE_AFTER_SECONDS ? undefined : `${seconds} 秒`;
  if (activity.phase === "retrying") return `${seconds} 秒`;
  if (activity.phase === "thinking") {
    return activity.chars ? `${seconds} 秒 · ${activity.chars.toLocaleString()} 字` : `${seconds} 秒`;
  }
  if (activity.phase === "running_tool") {
    return seconds >= TOOL_CLOCK_MIN_SECONDS && seconds < SLOW_TOOL_AFTER_SECONDS ? `${seconds} 秒` : undefined;
  }
  return undefined;
}

/**
 * The one live line under the conversation while a turn runs: what is happening right now and how long it
 * has been. A turn that thinks for 75 seconds no longer looks identical to one that answers in two. The
 * clock sits outside the announced status, so it is not read out every second; a failed step is not
 * repeated here either — it stays on its own row in the step card above.
 */
export function LiveStatus({ threadId }: { readonly threadId: string }): ReactElement | null {
  const streaming = useAppStore((s) => Boolean(s.streamingByThread[threadId]));
  const activity = useAppStore((s) => s.activityByThread[threadId]);
  const waitingForApproval = useAppStore((s) => s.pendingApprovals.some((a) => a.threadId === threadId));
  const phase = activity?.phase;
  const [now, setNow] = useState(() => Date.now());

  // One ticker per phase: the clock restarts whenever what is happening changes.
  useEffect(() => {
    if (!streaming) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [streaming, phase]);

  if (!streaming) return null;
  const note = elapsedNote(activity, now);

  return (
    <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      <AiStatus label={phaseName(activity, waitingForApproval, now)} />
      {note && <span>{note}</span>}
      {activity?.notice && <span className="text-foreground/80">· {activity.notice}</span>}
    </div>
  );
}
