import { ShieldAlert } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ApprovalRecord } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { ApprovalSubjectBlock, APPROVAL_NOTE_PLACEHOLDER, APPROVAL_SAFETY_LINE } from "@/components/domains/ApprovalSubject";
import { approvalTitle, canAlwaysAllowTool, grantOf } from "@shared/approvalSurface";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import { formatToolLabel } from "@/lib/labels";

export interface InlineApprovalBarProps {
  readonly approval: ApprovalRecord;
  readonly onResolve: (
    decision: "approved" | "denied",
    note?: string,
    alwaysAllowTool?: boolean,
    allowSameSite?: boolean,
  ) => Promise<void>;
  readonly compact?: boolean;
  readonly onEditingChange?: (editing: boolean) => void;
  readonly className?: string;
}

/** The same approval as the app-level modal, in the conversation it belongs to, for after the modal is set aside. */
export function InlineApprovalBar({
  approval,
  onResolve,
  compact = false,
  onEditingChange,
  className,
}: InlineApprovalBarProps): ReactElement {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [focused, setFocused] = useState(false);
  const grant = grantOf(approval.payloadJson);
  const canAlwaysAllow = canAlwaysAllowTool(approval);
  const title = approvalTitle(approval, formatToolLabel(approval.toolName));

  useEffect(() => {
    onEditingChange?.(focused || note.trim().length > 0);
    return () => onEditingChange?.(false);
  }, [focused, note, onEditingChange]);

  const handle = async (
    decision: "approved" | "denied",
    alwaysAllowTool?: boolean,
    allowSameSite?: boolean,
  ): Promise<void> => {
    setBusy(true);
    try {
      await onResolve(decision, note.trim() || undefined, alwaysAllowTool, allowSameSite);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? `${err.message}。拍板未生效，卡片保留，可再次点击重试。`
          : "拍板失败，卡片保留，可再次点击重试。",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="region"
      aria-label="需要你拍板的外发操作"
      data-resource-ref={formatResourceRef({ kind: "approval", target: approval.id })}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border border-warning/40 bg-card shadow-raised",
        compact ? "p-3.5" : "my-2 p-4",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
            <span>{compact ? title : `等待你的确认 · ${title}`}</span>
            {compact ? (
              <span className="text-[11px] font-normal text-muted-foreground">你批准之前不会执行</span>
            ) : (
              <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning">等待确认</span>
            )}
          </div>
          {!compact && <p className="text-[11px] text-muted-foreground">{APPROVAL_SAFETY_LINE}</p>}
        </div>
      </div>

      <ApprovalSubjectBlock payloadJson={approval.payloadJson} compact={compact} />

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          aria-label="修改意见（随「打回修改」一起交给助手）"
          placeholder={APPROVAL_NOTE_PLACEHOLDER}
          className="min-w-[180px] flex-1"
        />
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void handle("denied")}>
          {note.trim() ? "打回修改" : "拒绝"}
        </Button>
        {canAlwaysAllow && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void handle("approved", true)}>
            总是允许此工具
          </Button>
        )}
        {grant && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void handle("approved", false, true)}
          >
            本轮同类操作不再问：{grant.label}
          </Button>
        )}
        <Button size="sm" variant="default" disabled={busy} onClick={() => void handle("approved")}>
          批准执行
        </Button>
      </div>
    </div>
  );
}
