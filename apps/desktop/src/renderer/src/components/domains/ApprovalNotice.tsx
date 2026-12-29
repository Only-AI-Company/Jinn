import { ArrowRight, ShieldAlert } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import { ApprovalSubjectBlock, APPROVAL_NOTE_PLACEHOLDER, APPROVAL_SAFETY_LINE } from "@/components/domains/ApprovalSubject";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { approvalTitle, canAlwaysAllowTool, grantOf, noticeStepsAside } from "@shared/approvalSurface";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatResourceRef } from "@shared/resourceRefs";
import { formatToolLabel } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

/**
 * The one place an approval reaches the person wherever they are: a card in the corner of the
 * window, over any page, that stays until it is decided. It never covers the window and never
 * stops anything — the assistant waits, the person does not — and it steps aside only for the
 * browser pane's own confirmation, which sits beside the page it is about.
 *
 * It sits bottom-left on purpose: the native browser view is always drawn above the interface on
 * the right, and a card there would be hidden behind it.
 */
export function ApprovalNotice(): ReactElement {
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const page = useAppStore((s) => s.page);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const setActiveThread = useAppStore((s) => s.setActiveThread);

  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const shown = pendingApprovals.filter((a) => !noticeStepsAside(a, { page, activeThreadId }));
  // Set aside is not refused: what was put off stays counted, one click away, until it is decided.
  const putOff = shown.filter((a) => dismissedIds.has(a.id)).length;
  const approval = shown.find((a) => !dismissedIds.has(a.id)) ?? null;

  if (!approval) {
    return putOff > 0 ? (
      <div className="pointer-events-auto">
        <Button
          size="sm"
          variant="outline"
          aria-label={`展开待拍板的通知`}
          onClick={() => setDismissedIds(new Set())}
        >
          <ShieldAlert className="mr-1.5 size-3.5 text-warning" />
          {putOff} 项待拍板
        </Button>
      </div>
    ) : (
      <div className="hidden" />
    );
  }

  const index = pendingApprovals.findIndex((a) => a.id === approval.id) + 1;
  const grant = grantOf(approval.payloadJson);
  const canAlwaysAllow = canAlwaysAllowTool(approval);
  const title = approvalTitle(approval, formatToolLabel(approval.toolName));
  const elsewhere = page !== "chat" || activeThreadId !== approval.threadId;

  const decide = async (decision: "approved" | "denied", alwaysAllowTool?: boolean, allowSameSite?: boolean): Promise<void> => {
    setBusy(true);
    try {
      await resolveApproval(approval.id, decision, note.trim() || undefined, alwaysAllowTool, allowSameSite);
      setNote("");
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。拍板未生效，卡片保留，可重试。` : "拍板失败，卡片保留，可重试。");
    } finally {
      setBusy(false);
    }
  };

  const dismiss = (): void => {
    setDismissedIds((prev) => new Set(prev).add(approval.id));
    setNote("");
  };

  return (
    <div
      role="alertdialog"
      aria-label="需要你拍板的外发操作"
      data-resource-ref={formatResourceRef({ kind: "approval", target: approval.id })}
      className="pointer-events-auto flex w-full flex-col gap-3 rounded-2xl border border-warning/40 bg-card p-4 shadow-raised"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
              <span>需要你拍板 · {title}</span>
              <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning">等待确认</span>
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
              来自对话
              <ResourceChip ref={formatResourceRef({ kind: "thread", target: approval.threadId })} />
              {pendingApprovals.length > 1 ? ` · 第 ${index} / ${pendingApprovals.length} 项` : ""}
            </p>
          </div>
        </div>
        <Button size="xs" variant="ghost" disabled={busy} onClick={dismiss}>
          稍后处理
        </Button>
      </div>

      <div className="rounded-xl bg-surface-recessed p-3 text-xs">
        <ApprovalSubjectBlock payloadJson={approval.payloadJson} />
      </div>

      <Input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        aria-label="修改意见（随「打回修改」一起交给助手）"
        placeholder={APPROVAL_NOTE_PLACEHOLDER}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-muted-foreground">{APPROVAL_SAFETY_LINE}</p>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {elsewhere && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveThread(approval.threadId)}>
              去对话
              <ArrowRight className="ml-1 size-3" />
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("denied")}>
            {note.trim() ? "打回修改" : "拒绝"}
          </Button>
          {grant && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("approved", undefined, true)}>
              本轮同类操作不再问：{grant.label}
            </Button>
          )}
          {canAlwaysAllow && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("approved", true)}>
              总是允许此工具
            </Button>
          )}
          <Button size="sm" variant="default" disabled={busy} onClick={() => void decide("approved")}>
            批准执行
          </Button>
        </div>
      </div>
    </div>
  );
}
