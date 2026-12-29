import { ShieldAlert } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ApprovalRecord } from "@shared/domain";
import { describeApproval } from "@shared/approvalSubject";
import { approvalTitle, grantOf } from "@shared/approvalSurface";
import { Button } from "@/components/ui/button";
import { formatToolLabel } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

export interface BrowserApprovalRailProps {
  readonly approval: ApprovalRecord;
  /** How many browser approvals are waiting for this conversation, this one included. */
  readonly pendingCount: number;
}

/**
 * A confirmation for the browser, in the browser pane. It sits outside the native view's bounds,
 * so the page it is about stays visible while the person decides; the viewport gives up only the
 * rail's height. Never an app-wide modal, and never the Overlay Guard's frozen frame.
 */
export function BrowserApprovalRail({ approval, pendingCount }: BrowserApprovalRailProps): ReactElement {
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const [busy, setBusy] = useState(false);
  const { subject, rest } = describeApproval(approval.payloadJson);
  const grant = grantOf(approval.payloadJson);
  const title = approvalTitle(approval, formatToolLabel(approval.toolName));

  const decide = async (decision: "approved" | "denied", allowSameSite?: boolean): Promise<void> => {
    setBusy(true);
    try {
      await resolveApproval(approval.id, decision, undefined, undefined, allowSameSite);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? `${err.message}。确认未生效，这一条仍然等着，可以重试。`
          : "确认未生效，这一条仍然等着，可以重试。",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="region"
      aria-label="浏览器操作确认"
      className="space-y-2 border-b border-warning/40 bg-warning/5 px-3 py-2"
    >
      {/* What is about to happen has the whole width to itself: in a narrow pane the buttons would
          squeeze it to nothing, and it is the one thing the person is deciding about. */}
      <div className="flex min-w-0 items-start gap-2">
        <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-medium" title={`${subject.heading}：${subject.body}`}>
            需要你确认 · {title}
            {pendingCount > 1 ? ` · 还有 ${pendingCount - 1} 项` : ""}
          </div>
          {/* Up to three lines, kept as written: a request for scope says what, why, and what stays asked. */}
          <div className="line-clamp-3 text-[11px] whitespace-pre-line text-muted-foreground" title={subject.body}>
            {subject.body}
          </div>
          {rest && (
            <details className="mt-1">
              <summary className="cursor-pointer select-none text-[10.5px] text-muted-foreground hover:text-foreground">
                查看完整参数与内容
              </summary>
              <pre className="mt-1 max-h-32 overflow-auto rounded-md border border-border bg-card p-2 font-mono text-[10.5px] whitespace-pre-wrap break-all text-foreground">
                {rest}
              </pre>
            </details>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("denied")}>
          拒绝
        </Button>
        {grant && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("approved", true)}>
            本轮同类操作不再问：{grant.label}
          </Button>
        )}
        <Button size="sm" variant="default" disabled={busy} onClick={() => void decide("approved")}>
          批准执行
        </Button>
      </div>
    </div>
  );
}
