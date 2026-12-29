import { Clock } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { cn } from "@/lib/cn";
import { DEFAULT_WAIT_TIMEOUT_MS, parseStartTimeMs, remainingCountdown } from "@/lib/countdown";

export interface CountdownBadgeProps {
  readonly startedAt: string | number | null | undefined;
  readonly timeoutMs?: number;
  readonly className?: string;
}

/** Live remaining-time badge for time-bounded approval and browser handoff cards. */
export function CountdownBadge({
  startedAt,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  className,
}: CountdownBadgeProps): ReactElement | null {
  const startedAtMs = parseStartTimeMs(startedAt);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (startedAtMs === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAtMs]);

  if (startedAtMs === null) return null;
  const state = remainingCountdown(startedAtMs, now, timeoutMs);

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10.5px]",
        state.urgent ? "bg-warning/15 font-medium text-warning" : "bg-muted/70 text-muted-foreground",
        className,
      )}
      title="超时未确认将自动取消，不会执行外部操作"
    >
      <Clock className="size-2.5" />
      {state.label}
    </span>
  );
}
