import type { ReactElement } from "react";

/** Saved execution checkpoints are read-only here and updated through the task workflow. */
export function TaskExecutionSummary({
  progressSummary,
  nextAction,
}: {
  readonly progressSummary: string;
  readonly nextAction: string | null;
}): ReactElement {
  return (
    <>
      {progressSummary.trim() && (
        <div className="rounded-lg bg-surface-recessed/45 px-2.5 py-1.5 text-xs text-muted-foreground">
          <span className="font-medium">执行记录：</span>
          <span className="whitespace-pre-wrap break-words text-foreground/80">{progressSummary}</span>
        </div>
      )}
      {nextAction?.trim() && (
        <div className="rounded-lg bg-surface-recessed/45 px-2.5 py-1.5 text-xs text-muted-foreground">
          <span className="font-medium">下一步：</span>
          <span className="whitespace-pre-wrap break-words text-foreground/80">{nextAction}</span>
        </div>
      )}
    </>
  );
}
