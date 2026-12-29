import { Bell, X } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import type { NotificationRecord } from "@shared/notifications";
import type { ActionProposalRecord } from "@shared/domain";
import { PROPOSAL_ACTIONABLE } from "@shared/proposalStatus";
import { parseResourceRef } from "@shared/resourceRefs";
import { ProposalActions } from "@/components/domains/ProposalActions";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDateTime } from "@/lib/datetime";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

/** What the last cleanup did, kept in the dialog so its undo is reachable without a toast behind the modal. */
interface CleanupNotice {
  readonly ids: readonly string[];
  readonly message: string;
  readonly failed?: boolean;
}

/**
 * What waits for the person: one short row per thing, newest first. The row is the action; the
 * source is only a label, so a click never lands on the plugin page by accident. A row can also be
 * cleaned where it stands — the person may have already dealt with the thing on its own page — and
 * both the single and the whole-list cleanup can be undone from the message left in the dialog.
 *
 * A row for a proposal carries the word the person may say on it, right there: it is not cleaned,
 * it is answered, and it goes when the step is settled.
 */
export function NotificationCenter(): ReactElement {
  const open = useAppStore((state) => state.notificationOpen);
  const setOpen = useAppStore((state) => state.setNotificationOpen);
  const notifications = useAppStore((state) => state.notifications);
  const total = useAppStore((state) => state.notificationTotal);
  const loading = useAppStore((state) => state.notificationLoading);
  const error = useAppStore((state) => state.notificationError);
  const load = useAppStore((state) => state.loadNotifications);
  const loadMore = useAppStore((state) => state.loadMoreNotifications);
  const openNotification = useAppStore((state) => state.openNotification);
  const dismiss = useAppStore((state) => state.dismissNotification);
  const dismissAll = useAppStore((state) => state.dismissAllNotifications);
  const restore = useAppStore((state) => state.restoreNotifications);
  const proposals = useAppStore((state) => state.proposals);
  const loadProposals = useAppStore((state) => state.loadProposals);
  const decideProposal = useAppStore((state) => state.decideProposal);
  const [cleanup, setCleanup] = useState<CleanupNotice | null>(null);

  useOverlayGuard(open);

  useEffect(() => {
    // The undo bar belongs to this visit; a later opening starts from what is actually there.
    if (!open) setCleanup(null);
    // A row for a proposal says what may be said on it from the proposal's own status.
    else void loadProposals();
  }, [open, loadProposals]);

  const proposalOf = (record: NotificationRecord): ActionProposalRecord | undefined => {
    const ref = record.target.ref ? parseResourceRef(record.target.ref) : null;
    return ref?.kind === "proposal" ? proposals.find((proposal) => proposal.id === ref.target) : undefined;
  };

  const handleDismissOne = (record: NotificationRecord): void => {
    void dismiss(record.id).then((ok) => {
      setCleanup(
        ok
          ? { ids: [record.id], message: "已清理这条通知" }
          : { ids: [], message: "清理失败，这条通知还在；可以直接重试。", failed: true },
      );
    });
  };

  const handleDismissAll = (): void => {
    void dismissAll().then(({ ok, ids }) => {
      if (!ok) {
        setCleanup({ ids: [], message: "清理失败，通知都还在；可以直接重试。", failed: true });
        return;
      }
      if (ids.length === 0) {
        setCleanup(null);
        return;
      }
      setCleanup({ ids, message: `已清理 ${ids.length} 条通知` });
    });
  };

  const handleUndo = (): void => {
    if (!cleanup || cleanup.ids.length === 0) return;
    const ids = cleanup.ids;
    void restore(ids).then((ok) => {
      setCleanup(ok ? null : { ids, message: "撤销失败，这些通知保持已清理；可以再试一次。", failed: true });
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[70vh] max-w-lg overflow-hidden">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-8">
            <DialogTitle className="flex items-center gap-2 text-[15px] font-semibold">
              <Bell className="size-4" />
              通知
            </DialogTitle>
            {notifications.length > 0 && (
              <Button
                size="xs"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground"
                onClick={handleDismissAll}
              >
                全部清理
              </Button>
            )}
          </div>
        </DialogHeader>

        {cleanup && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-recessed px-3 py-2 text-xs">
            <span className={cleanup.failed ? "text-destructive" : "text-muted-foreground"}>
              {cleanup.message}
            </span>
            {cleanup.ids.length > 0 && (
              <Button size="xs" variant="ghost" onClick={handleUndo}>
                撤销
              </Button>
            )}
          </div>
        )}

        {error ? (
          <div className="space-y-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <p>{error}</p>
            <p className="text-muted-foreground">已有记录没有改动；可以重新读取。</p>
            <Button size="sm" variant="outline" onClick={() => void load(true)}>
              重试
            </Button>
          </div>
        ) : loading && notifications.length === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">正在读取通知…</p>
        ) : notifications.length === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">现在没有需要你处理的事。</p>
        ) : (
          <div className="max-h-[52vh] overflow-y-auto">
            <div className="divide-y divide-border rounded-xl border border-border">
              {notifications.map((record) => {
                const proposal = proposalOf(record);
                if (proposal) {
                  return (
                    <div
                      key={record.id}
                      data-notification-id={record.id}
                      className="flex flex-col gap-2 px-3 py-2.5 transition-colors hover:bg-accent/40 focus-within:bg-accent/40"
                    >
                      <button
                        type="button"
                        onClick={() => void openNotification(record)}
                        className="flex min-w-0 cursor-pointer flex-col gap-1 text-left focus-visible:outline-none"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <ResourceChip ref={record.source} interactive={false} />
                          <span className="min-w-0 truncate text-[13px] font-medium">{record.title}</span>
                        </div>
                        {record.detail && (
                          <p className="truncate text-[11px] text-muted-foreground">{record.detail}</p>
                        )}
                        <span className="text-[10px] text-muted-foreground">{formatDateTime(record.updatedAt)}</span>
                      </button>
                      {PROPOSAL_ACTIONABLE.has(proposal.status) && (
                        <ProposalActions
                          proposal={proposal}
                          onDecide={(decision, note) => decideProposal(proposal.id, decision, note)}
                        />
                      )}
                    </div>
                  );
                }
                return (
                <div
                  key={record.id}
                  className="flex items-start transition-colors hover:bg-accent/40 focus-within:bg-accent/40"
                >
                  <button
                    type="button"
                    data-notification-id={record.id}
                    onClick={() => void openNotification(record)}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 px-3 py-2.5 text-left focus-visible:bg-accent/40 focus-visible:outline-none"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <ResourceChip ref={record.source} interactive={false} />
                      <span className="min-w-0 truncate text-[13px] font-medium">{record.title}</span>
                      {record.count > 1 && <Badge variant="accent">{record.count}</Badge>}
                    </div>
                    {record.detail && (
                      <p className="truncate text-[11px] text-muted-foreground">{record.detail}</p>
                    )}
                    <span className="text-[10px] text-muted-foreground">{formatDateTime(record.updatedAt)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`清理通知：${record.title}`}
                    title="清理这条通知"
                    onClick={() => handleDismissOne(record)}
                    className="mt-2 mr-1.5 shrink-0 rounded-md p-1 text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                );
              })}
            </div>
            {notifications.length < total && (
              <div className="flex justify-center pt-2">
                <Button size="xs" variant="ghost" disabled={loading} onClick={() => void loadMore()}>
                  {loading ? "读取中…" : "加载更多"}
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
