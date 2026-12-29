import { AlertCircle } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";

export interface ErrorBannerProps {
  readonly whatHappened: string;
  readonly whatToDo: string;
  readonly whatIsSafe: string;
  readonly onRetry?: () => void;
}

/** Strict 3-part error presentation per AGENT-CONSTITUTION §3.2. */
export function ErrorBanner({
  whatHappened,
  whatToDo,
  whatIsSafe,
  onRetry,
}: ErrorBannerProps): ReactElement {
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-xl border border-[var(--destructive)]/30 bg-[var(--destructive)]/10 p-4 text-[13px]"
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--destructive)]" />
        <div className="flex-1 space-y-1">
          <div className="font-medium text-[var(--foreground)]">{whatHappened}</div>
          <div className="text-[12px] text-[var(--muted-foreground)]">{whatToDo}</div>
          <div className="text-[12px] text-[var(--muted-foreground)]">{whatIsSafe}</div>
        </div>
        {onRetry && (
          <Button size="sm" variant="secondary" onClick={onRetry}>
            重试
          </Button>
        )}
      </div>
    </div>
  );
}
