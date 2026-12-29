import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Send, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { isBrowserApproval } from "@shared/approvalSurface";
import { formatResourceRef } from "@shared/resourceRefs";
import { InlineApprovalBar } from "@/components/domains/InlineApprovalBar";
import { ProposalCard } from "@/components/domains/ProposalCard";
import {
  buildDecisionItems,
  decisionSlidePreview,
  resolveActiveDecisionId,
  summarizeDecisionClusters,
  type DecisionItem,
} from "@/components/domains/decisionDeckModel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { formatToolLabel } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

/** Brief hover intent prevents accidental switching as the cursor passes across slides. */
const HOVER_EXPAND_DELAY_MS = 110;
/** Short cooldown after switching absorbs horizontal layout shifts so neighbor slides never ping-pong. */
const LAYOUT_SETTLE_COOLDOWN_MS = 240;

/**
 * Anchored bottom deck above the composer for a conversation's waiting approvals and proposals.
 *
 * - Keeps the scrollable conversation timeline completely uncluttered.
 * - Arranges waiting items left-to-right like slides: the earliest item is expanded by default;
 *   hovering (with intent/cooldown) or clicking any other slide enlarges it in place.
 * - Can collapse downwards into a single summary bar with channel counts and expand back up.
 */
export function DecisionDeck({ threadId }: { readonly threadId: string }): ReactElement | null {
  const threadProposals = useAppStore((s) => s.threadProposals);
  const proposalsError = useAppStore((s) => s.proposalsError);
  const loadThreadProposals = useAppStore((s) => s.loadThreadProposals);
  const decideProposal = useAppStore((s) => s.decideProposal);
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const browserPaneInView = useAppStore((s) => {
    if (!s.workbenchOpen) return false;
    const active = s.workbenchTabs.find((tab) => tab.id === s.activeWorkbenchTabId) ?? s.workbenchTabs[0];
    return active?.kind === "browser";
  });

  const [collapsed, setCollapsed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingLocked, setEditingLocked] = useState(false);

  const prevIdsRef = useRef<readonly string[]>([]);
  const prevBlockingCountRef = useRef(0);
  const hoverTimerRef = useRef<number | null>(null);
  const cooldownUntilRef = useRef(0);
  const slideRefs = useRef<Map<string, HTMLElement>>(new Map());

  useEffect(() => {
    void loadThreadProposals(threadId);
  }, [threadId, loadThreadProposals]);

  // Reset per-conversation deck state when switching threads.
  useEffect(() => {
    setCollapsed(false);
    setSelectedId(null);
    setEditingLocked(false);
    prevIdsRef.current = [];
    prevBlockingCountRef.current = 0;
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, [threadId]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
    };
  }, []);

  const threadApprovals = useMemo(
    () =>
      pendingApprovals.filter(
        (approval) => approval.threadId === threadId && !(browserPaneInView && isBrowserApproval(approval)),
      ),
    [pendingApprovals, threadId, browserPaneInView],
  );

  const items = useMemo(
    () => buildDecisionItems(threadApprovals, threadProposals),
    [threadApprovals, threadProposals],
  );

  const clusters = useMemo(
    () => summarizeDecisionClusters(items, formatToolLabel),
    [items],
  );

  // If a brand-new live blocking approval arrives while collapsed, pop the deck back open so the user
  // sees the active turn is waiting for them.
  useEffect(() => {
    const count = threadApprovals.length;
    if (count > prevBlockingCountRef.current) {
      setCollapsed(false);
      const newestBlocking = items.find((item) => item.kind === "approval");
      if (newestBlocking) setSelectedId(newestBlocking.id);
    }
    prevBlockingCountRef.current = count;
  }, [threadApprovals.length, items]);

  const activeId = useMemo(
    () => resolveActiveDecisionId(items, selectedId, prevIdsRef.current),
    [items, selectedId],
  );

  useEffect(() => {
    prevIdsRef.current = items.map((item) => item.id);
    if (activeId !== selectedId) {
      setSelectedId(activeId);
    }
  }, [items, activeId, selectedId]);

  const activeIndex = useMemo(
    () => (activeId ? Math.max(0, items.findIndex((item) => item.id === activeId)) : 0),
    [items, activeId],
  );

  const cancelHoverTimer = useCallback((): void => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const scrollSlideIntoView = useCallback((id: string): void => {
    requestAnimationFrame(() => {
      const node = slideRefs.current.get(id);
      if (node && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
      }
    });
  }, []);

  const activateSlide = useCallback(
    (id: string, source: "hover" | "click"): void => {
      cancelHoverTimer();
      cooldownUntilRef.current = Date.now() + LAYOUT_SETTLE_COOLDOWN_MS;
      setCollapsed(false);
      setSelectedId(id);
      if (source === "click") {
        setEditingLocked(false);
      }
      scrollSlideIntoView(id);
    },
    [cancelHoverTimer, scrollSlideIntoView],
  );

  const scheduleHoverActivate = useCallback(
    (id: string): void => {
      if (editingLocked || id === activeId) return;
      if (Date.now() < cooldownUntilRef.current) return;
      cancelHoverTimer();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        if (Date.now() < cooldownUntilRef.current) return;
        activateSlide(id, "hover");
      }, HOVER_EXPAND_DELAY_MS);
    },
    [editingLocked, activeId, cancelHoverTimer, activateSlide],
  );

  const stepSlide = useCallback(
    (delta: -1 | 1): void => {
      if (items.length <= 1) return;
      const nextIndex = (activeIndex + delta + items.length) % items.length;
      const next = items[nextIndex];
      if (next) activateSlide(next.id, "click");
    },
    [items, activeIndex, activateSlide],
  );

  const focusCluster = useCallback(
    (clusterKey: string): void => {
      const clusterItems = items.filter(
        (item) => decisionSlidePreview(item, formatToolLabel).title === clusterKey,
      );
      if (clusterItems.length === 0) return;
      // Clicking the already-focused cluster cycles within that cluster; otherwise jumps to its first slide.
      const currentPos = clusterItems.findIndex((item) => item.id === activeId);
      const target =
        !collapsed && currentPos >= 0 && clusterItems.length > 1
          ? clusterItems[(currentPos + 1) % clusterItems.length]!
          : clusterItems[0]!;
      activateSlide(target.id, "click");
    },
    [items, activeId, collapsed, activateSlide],
  );

  if (items.length === 0) {
    if (!proposalsError) return null;
    return (
      <div className="shrink-0 px-6 pb-2">
        <div className="mx-auto w-full max-w-[720px] space-y-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          <p>等你决定的操作这次没能读出来：{proposalsError}</p>
          <p className="text-muted-foreground">点「重试」再读一次；你的批准和拒绝都还在，没有任何操作被发出。</p>
          <Button size="sm" variant="outline" onClick={() => void loadThreadProposals(threadId)}>
            重试
          </Button>
        </div>
      </div>
    );
  }

  const hasBlocking = items.some((item) => item.kind === "approval");
  const HeaderIcon = hasBlocking ? ShieldAlert : Send;
  const activeItem = items.find((item) => item.id === activeId) ?? items[0]!;
  const activeClusterKey = decisionSlidePreview(activeItem, formatToolLabel).title;

  const setSlideRef = (id: string) => (node: HTMLElement | null): void => {
    if (node) slideRefs.current.set(id, node);
    else slideRefs.current.delete(id);
  };

  return (
    <div className="shrink-0 px-6 pb-2">
      <section
        aria-label="待决定操作托盘"
        className="mx-auto w-full max-w-[720px] overflow-hidden rounded-xl border border-border/85 bg-surface-raised shadow-raised"
      >
        {/* Top bar: doubles as the single-line collapsed dock */}
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
            <button
              type="button"
              onClick={() => setCollapsed((prev) => !prev)}
              className="flex shrink-0 items-center gap-1.5 rounded-md text-left text-xs font-semibold text-foreground transition-colors hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <HeaderIcon className="size-3.5 shrink-0 text-warning" />
              <span className="tabular-nums">
                {items.length} 项{hasBlocking ? "待确认" : "等你决定"}
              </span>
            </button>

            {(collapsed || items.length > 1) && (
              <div className="flex min-w-0 items-center gap-1.5">
                {clusters.map((cluster) => {
                  const isCurrent = !collapsed && cluster.key === activeClusterKey;
                  return (
                    <button
                      key={cluster.key}
                      type="button"
                      onClick={() => focusCluster(cluster.key)}
                      title={`切换到「${cluster.label}」`}
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isCurrent
                          ? "border-warning/45 bg-warning/15 text-foreground"
                          : "border-border/80 bg-background/70 text-muted-foreground hover:border-warning/40 hover:text-foreground",
                      )}
                    >
                      <span className="max-w-[140px] truncate">{cluster.label}</span>
                      <span className="tabular-nums text-[10px] opacity-80">{cluster.count}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {!collapsed && items.length > 1 && (
              <div className="mr-1 flex items-center gap-0.5 text-[11px] text-muted-foreground">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="上一项"
                  title="上一项"
                  onClick={() => stepSlide(-1)}
                >
                  <ChevronLeft className="size-3.5" />
                </Button>
                <span className="min-w-[34px] text-center tabular-nums">
                  {activeIndex + 1} / {items.length}
                </span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="下一项"
                  title="下一项"
                  onClick={() => stepSlide(1)}
                >
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            )}

            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={!collapsed}
              aria-label={collapsed ? "展开待决定面板" : "向下收起待决定面板"}
              onClick={() => setCollapsed((prev) => !prev)}
              className="gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <span>{collapsed ? "展开" : "收起"}</span>
              {collapsed ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </Button>
          </div>
        </div>

        {/* Non-blocking warning if loading proposals errored while approvals still render */}
        {!collapsed && proposalsError && (
          <div className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
            <span className="truncate">部分待决定项读取失败：{proposalsError}</span>
            <Button size="xs" variant="outline" onClick={() => void loadThreadProposals(threadId)}>
              重试
            </Button>
          </div>
        )}

        {/* Horizontal slide strip: earliest/hovered item enlarged, remaining items arranged left-to-right */}
        {!collapsed && (
          <div
            className="jinn-md-scroll flex items-stretch gap-2 overflow-x-auto px-2.5 pb-2.5 pt-0.5"
            onMouseLeave={cancelHoverTimer}
          >
            {items.map((item, idx) => {
              const isActive = item.id === activeItem.id;
              if (isActive) {
                return (
                  <div
                    key={item.id}
                    ref={setSlideRef(item.id)}
                    className={cn(
                      "transition-[width] duration-200 ease-out motion-reduce:transition-none",
                      items.length === 1 ? "w-full" : "w-[min(460px,calc(100%-92px))] min-w-[300px] shrink-0",
                    )}
                  >
                    {renderExpandedCard(item, decideProposal, resolveApproval, setEditingLocked)}
                  </div>
                );
              }

              const preview = decisionSlidePreview(item, formatToolLabel);
              const SlideIcon = preview.isBlocking ? ShieldAlert : Send;
              const resourceRef = formatResourceRef(
                item.kind === "proposal"
                  ? { kind: "proposal", target: item.record.id }
                  : { kind: "approval", target: item.record.id },
              );

              const showSlideStatusBadge = preview.isBlocking || preview.statusLabel !== "等你决定";

              return (
                <button
                  key={item.id}
                  ref={setSlideRef(item.id)}
                  type="button"
                  data-resource-ref={resourceRef}
                  aria-label={`查看第 ${idx + 1} 项：${preview.title}`}
                  onMouseEnter={() => scheduleHoverActivate(item.id)}
                  onMouseLeave={cancelHoverTimer}
                  onClick={() => activateSlide(item.id, "click")}
                  className="group flex w-[136px] shrink-0 flex-col justify-between gap-2 rounded-xl border border-border/80 bg-surface-recessed/75 p-2.5 text-left transition-[border-color,background-color,box-shadow] duration-150 ease-out motion-reduce:transition-none hover:border-warning/55 hover:bg-card hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-1">
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium tabular-nums text-muted-foreground">
                        <SlideIcon className="size-3 shrink-0 text-warning" />
                        #{idx + 1}
                      </span>
                      {showSlideStatusBadge && (
                        <span className="rounded-full bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                          {preview.statusLabel}
                        </span>
                      )}
                    </div>

                    <div className="line-clamp-2 text-xs font-semibold leading-snug text-foreground">
                      {preview.title}
                    </div>

                    {preview.primary && (
                      <p className="line-clamp-3 break-all text-[11px] leading-snug text-foreground/80">
                        {preview.primary}
                      </p>
                    )}

                    {preview.secondary && (
                      <p className="line-clamp-3 text-[11px] leading-snug text-muted-foreground">
                        {preview.secondary}
                      </p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

function renderExpandedCard(
  item: DecisionItem,
  decideProposal: (
    id: string,
    decision: "approved" | "denied" | "revise",
    note?: string,
  ) => Promise<import("@shared/domain").ActionProposalRecord>,
  resolveApproval: (
    id: string,
    decision: "approved" | "denied",
    note?: string,
    alwaysAllowTool?: boolean,
    allowSameSite?: boolean,
  ) => Promise<void>,
  onEditingChange: (editing: boolean) => void,
): ReactElement {
  if (item.kind === "proposal") {
    return (
      <ProposalCard
        proposal={item.record}
        compact
        onEditingChange={onEditingChange}
        className="h-full border-warning/50"
        onDecide={(decision, note) => decideProposal(item.record.id, decision, note)}
      />
    );
  }
  return (
    <InlineApprovalBar
      approval={item.record}
      compact
      onEditingChange={onEditingChange}
      className="h-full border-warning/50"
      onResolve={(decision, note, alwaysAllowTool, allowSameSite) =>
        resolveApproval(item.record.id, decision, note, alwaysAllowTool, allowSameSite)
      }
    />
  );
}
