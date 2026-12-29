import { ChevronDown, ChevronRight, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { ThreadRecord } from "@shared/domain";
import { useAppStore } from "@/store/useAppStore";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { groupChannelThreads, type DailyDateGroup, type GroupedSidebarThreads, type RhythmSessionBucket } from "@/lib/threadGrouping";

export type SidebarTabId = "daily" | "channels" | "goals" | "rhythms";
const TAB_STORAGE_KEY = "jinn.sidebar.threadTab";
function readStoredTab(): SidebarTabId {
  try {
    const value = window.localStorage.getItem(TAB_STORAGE_KEY);
    return value === "channels" || value === "goals" || value === "rhythms" ? value : "daily";
  } catch {
    return "daily";
  }
}

export interface SidebarThreadSectionsProps {
  readonly activeThreadId: string | null;
  readonly grouped: GroupedSidebarThreads;
  readonly attentionIds: ReadonlySet<string>;
  readonly onCreateNewThread: () => void;
  readonly renderThreadRow: (
    thread: ThreadRecord,
    options?: { readonly inGoalGroup?: boolean; readonly inRhythmBucket?: boolean; readonly resolveGoalTitle?: boolean },
  ) => ReactElement;
}

export function SidebarThreadSections({
  activeThreadId,
  grouped,
  attentionIds,
  onCreateNewThread,
  renderThreadRow,
}: SidebarThreadSectionsProps): ReactElement {
  const [charterId, setCharterId] = useState<string | null>(null);
  const charter = useAppStore(s => s.goals.find(g => g.id === charterId));
  const [tab, setTabState] = useState<SidebarTabId>(readStoredTab);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [expandedRhythmBuckets, setExpandedRhythmBuckets] = useState<Readonly<Record<string, boolean>>>({});
  const [searchQuery, setSearchQuery] = useState("");
  // A goal group folds its sessions behind one chevron; the person's folding persists. Sessions
  // inside show three at a time — the rest load only when 「加载更多」 is pressed.
  const GOAL_FOLD_KEY = "jinn.sidebar.goalGroupsFolded";
  const GOAL_VISIBLE = 3;
  const [foldedGoals, setFoldedGoals] = useState<Readonly<Record<string, boolean>>>(() => {
    try {
      const raw = window.localStorage.getItem(GOAL_FOLD_KEY);
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const [revealedGoals, setRevealedGoals] = useState<Readonly<Record<string, boolean>>>({});
  const DAILY_FOLD_KEY = "jinn.sidebar.dailyGroupsFolded";
  const [foldedDaily, setFoldedDaily] = useState<Readonly<Record<string, boolean>>>(() => {
    try {
      const raw = window.localStorage.getItem(DAILY_FOLD_KEY);
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const setDailyFolded = (key: string, folded: boolean): void => {
    setFoldedDaily((prev) => {
      const next = { ...prev, [key]: folded };
      try {
        window.localStorage.setItem(DAILY_FOLD_KEY, JSON.stringify(next));
      } catch {
        // Storage unavailable: the fold still applies for this session.
      }
      return next;
    });
  };
  const setGoalFolded = (goalId: string, folded: boolean): void => {
    setFoldedGoals((prev) => {
      const next = { ...prev, [goalId]: folded };
      try {
        window.localStorage.setItem(GOAL_FOLD_KEY, JSON.stringify(next));
      } catch {
        // Storage unavailable: the fold still applies for this session.
      }
      return next;
    });
  };
  const setTab = (next: SidebarTabId): void => {
    setTabState(next);
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, next);
    } catch {
      // Storage unavailable: the tab still switches for this session.
    }
  };

  // Follow the selected conversation after launch; on the first render keep the tab the person left on.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    if (!activeThreadId) return;
    if (grouped.archived.some(t => t.id === activeThreadId)) {
      setTab("daily");
      setArchivedOpen(true);
    } else if (grouped.channels.some(t => t.id === activeThreadId)) {
      setTab("channels");
    } else if (grouped.daily.some(t => t.id === activeThreadId)) {
      setTab("daily");
      const dateGroup = grouped.dailyDateGroups.find(g => g.threads.some(t => t.id === activeThreadId));
      if (dateGroup) setFoldedDaily(prev => ({ ...prev, [dateGroup.key]: false }));
    } else {
      const goalGroup = grouped.goals.find(g => g.threads.some(t => t.id === activeThreadId));
      if (goalGroup) {
        // The selected session must be visible: its group opens and its list reveals in full.
        setTab("goals");
        setFoldedGoals(prev => ({ ...prev, [goalGroup.goalId]: false }));
        setRevealedGoals(prev => ({ ...prev, [goalGroup.goalId]: true }));
        return;
      }
      const bucket = grouped.rhythms.find(b => b.latest.id === activeThreadId || b.earlier.some(t => t.id === activeThreadId));
      if (bucket) {
        setTab("rhythms");
        if (bucket.earlier.some(t => t.id === activeThreadId)) setExpandedRhythmBuckets(prev => ({ ...prev, [bucket.bucketKey]: true }));
      }
    }
    // A selected thread changes the history view; ordinary list refreshes must not override a user-selected tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeThreadId]);

  const toggleBucket = (bucketKey: string): void => {
    setExpandedRhythmBuckets((prev) => ({ ...prev, [bucketKey]: !prev[bucketKey] }));
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const searchMatches = useMemo(() => {
    if (!normalizedQuery) return null;
    const seen = new Set<string>();
    const all: ThreadRecord[] = [];
    const pushUnique = (list: readonly ThreadRecord[]): void => {
      for (const item of list) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          all.push(item);
        }
      }
    };
    pushUnique(grouped.attention);
    pushUnique(grouped.daily);
    pushUnique(grouped.channels);
    for (const g of grouped.goals) pushUnique(g.threads);
    for (const b of grouped.rhythms) {
      pushUnique([b.latest]);
      pushUnique(b.earlier);
    }
    pushUnique(grouped.archived);
    return all.filter((t) => {
      const hay = [
        t.title,
        t.id,
        t.partnerId,
        t.channelBinding?.channelName ?? "",
        t.channelBinding?.channelId ?? "",
        t.channelBinding?.bindingKey ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [grouped, normalizedQuery]);

  const channelGroups = groupChannelThreads(grouped.channels);

  return (
    <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
      {grouped.attention.length > 0 && (
        <div className="shrink-0">
          <div className="mb-1 px-2.5 text-[11px] font-semibold tracking-wide text-warning">待处理 / 进行中</div>
          <div className="space-y-0.5">
            {grouped.attention.map((t) => renderThreadRow(t, { resolveGoalTitle: true }))}
          </div>
        </div>
      )}

      {/* Horizontal 4-tab switcher + pure plus button so new chat sits cleanly beside the view filter */}
      <div className="flex shrink-0 items-center gap-1.5">
        <div
          role="tablist"
          aria-label="会话视角切换"
          className="grid min-w-0 flex-1 grid-cols-4 gap-0.5 rounded-full bg-black/[0.035] p-0.5 dark:bg-white/[0.045]"
        >
          {(
            [
              { id: "daily", label: "对话" },
              { id: "channels", label: "通道" },
              { id: "goals", label: "目标" },
              { id: "rhythms", label: "定时" },
            ] as const
          ).map((item) => {
            const active = tab === item.id;
            const showDot =
              (item.id === "channels" && grouped.channelHasAttention) ||
              (item.id === "goals" && grouped.goals.some((g) => g.hasAttention)) ||
              (item.id === "rhythms" && grouped.rhythmHasAttention);
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={cn(
                  "relative flex h-6 items-center justify-center gap-1 rounded-full text-[11px] font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring/60",
                  active
                    ? "bg-black/[0.075] text-foreground dark:bg-white/[0.12]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{item.label}</span>
                {showDot && <span className="size-1.5 rounded-full bg-warning" />}
              </button>
            );
          })}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="新对话"
          title="新对话"
          data-sidebar-new-thread="true"
          onClick={onCreateNewThread}
          className="size-7 shrink-0 rounded-full text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
        >
          <Plus className="size-3.5" />
        </Button>
      </div>

      <div className="relative shrink-0">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground/70" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索对话或通道..."
          aria-label="搜索会话"
          className="h-7 w-full rounded-full bg-black/[0.03] pl-7 pr-7 text-[11px] text-foreground placeholder:text-muted-foreground/70 outline-none transition-colors focus:bg-black/[0.05] dark:bg-white/[0.045] dark:focus:bg-white/[0.08]"
        />
        {searchQuery && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => setSearchQuery("")}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
        {searchMatches !== null ? (
          <div className="space-y-0.5">
            {searchMatches.length > 0 ? (
              searchMatches.map((t) => (
                <div key={t.id} className="space-y-0.5">
                  {renderThreadRow(t, { resolveGoalTitle: true })}
                  {t.channelBinding && (
                    <div className="px-3 text-[10px] text-muted-foreground">
                      通道 · {t.channelBinding.channelName?.trim() || "外部通道"}
                    </div>
                  )}
                </div>
              ))
            ) : (
              <div className="px-2.5 py-2 text-[11px] text-muted-foreground">未找到匹配的会话</div>
            )}
          </div>
        ) : (
          <>
        {tab === "daily" && (
          <>
            <div className="space-y-1.5">
              {grouped.dailyDateGroups.length > 0 ? (
                grouped.dailyDateGroups.map((group: DailyDateGroup) => {
                  const visible = group.threads.filter((t) => !attentionIds.has(t.id));
                  // 空组不渲染。最近 3 天是工作面，默认展开；「更早」整体收起——它就是那个
                  // 一级标题形态的加载更多：点一下展开全部，再点一下全部收起。
                  if (visible.length === 0) return null;
                  // 「更早」只被点开过才保持展开；其余组默认展开。
                  const folded = foldedDaily[group.key] ?? group.key === "older";
                  return (
                    <div key={group.key}>
                      <button
                        type="button"
                        aria-expanded={!folded}
                        onClick={() => setDailyFolded(group.key, !folded)}
                        className="mb-1 flex w-full items-center gap-1 px-2.5 text-[11px] font-semibold tracking-wide text-muted-foreground hover:text-foreground"
                      >
                        {folded ? <ChevronRight className="size-3 shrink-0" /> : <ChevronDown className="size-3 shrink-0" />}
                        <span className="truncate">{group.label}</span>
                        <span className="ml-auto flex shrink-0 items-center gap-1.5">
                          {group.hasAttention && <span className="size-1.5 rounded-full bg-warning" />}
                          {visible.length}
                        </span>
                      </button>
                      {!folded && (
                        <div className="space-y-0.5">
                          {visible.map((t) => renderThreadRow(t, { resolveGoalTitle: true }))}
                        </div>
                      )}
                    </div>
                  );
                })
              ) : (
                <div className="px-2.5 py-2 text-[11px] text-muted-foreground">暂无日常对话</div>
              )}
            </div>

            {grouped.archived.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="mb-1 flex items-center gap-1 px-2.5 text-[11px] font-semibold tracking-wide text-muted-foreground hover:text-foreground"
                >
                  {archivedOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                  <span>已归档 ({grouped.archived.length})</span>
                </button>
                {archivedOpen && (
                  <div className="space-y-0.5">{grouped.archived.map((t) => renderThreadRow(t))}</div>
                )}
              </div>
            )}
          </>
        )}

        {tab === "channels" && (
          <div className="space-y-2">
            {channelGroups.length > 0 ? (
              channelGroups.map((group) => (
                <section key={group.channelId} aria-label={`${group.channelName} 通道会话`}>
                  <div className="mb-1 flex items-center justify-between px-2.5 text-[11px] font-semibold tracking-wide text-muted-foreground">
                    <span className="truncate">{group.channelName}</span>
                    <span className="ml-2 flex shrink-0 items-center gap-1.5">
                      {group.hasAttention && <span className="size-1.5 rounded-full bg-warning" />}
                      {group.threads.length}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {group.threads.map((thread) => (
                      <div key={thread.id}>{renderThreadRow(thread)}</div>
                    ))}
                  </div>
                </section>
              ))
            ) : (
              <div className="px-2.5 py-2 text-[11px] text-muted-foreground">暂无外部通道会话</div>
            )}
          </div>
        )}

        {tab === "goals" &&
          (grouped.goals.length > 0 ? (
            grouped.goals.map((group) => {
              const visible = group.threads.filter((t) => !attentionIds.has(t.id));
              // A group whose every session sits in the attention section shows no bare header here.
              if (visible.length === 0) return null;
              const folded = foldedGoals[group.goalId] === true;
              const shown = revealedGoals[group.goalId] === true ? visible : visible.slice(0, GOAL_VISIBLE);
              const hidden = visible.length - shown.length;
              return (
                <div key={group.goalId}>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-expanded={!folded}
                      onClick={() => setGoalFolded(group.goalId, !folded)}
                      className="mb-1 flex min-w-0 flex-1 items-center gap-1 px-2.5 text-[11px] font-semibold tracking-wide text-muted-foreground hover:text-foreground"
                    >
                      {folded ? <ChevronRight className="size-3 shrink-0" /> : <ChevronDown className="size-3 shrink-0" />}
                      <span className="truncate">{group.goalTitle}</span>
                      <span className="ml-auto flex shrink-0 items-center gap-1.5">
                        {group.hasAttention && <span className="size-1.5 rounded-full bg-warning" />}
                        {visible.length}
                      </span>
                    </button>
                    <Button size="xs" variant="ghost" aria-label={`查看章程 · ${group.goalTitle}`}
                      title="群聊伙伴回答时会参考目标说明、成功标准和边界" onClick={() => setCharterId(group.goalId)}>
                      章程
                    </Button>
                  </div>
                  {!folded && (
                    <div className="space-y-0.5">
                      {shown.map((t) => renderThreadRow(t, { inGoalGroup: true }))}
                      {hidden > 0 && (
                        <button
                          type="button"
                          onClick={() => setRevealedGoals(prev => ({ ...prev, [group.goalId]: true }))}
                          className="flex items-center gap-1 px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          <ChevronDown className="size-2.5" />
                          <span>加载更多（{hidden}）</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            <div className="px-2.5 py-2 text-[11px] text-muted-foreground">暂无绑定目标的会话</div>
          ))}

        {tab === "rhythms" &&
          (grouped.rhythms.length > 0 ? (
            <div className="space-y-1.5">
              {grouped.rhythms.map((bucket: RhythmSessionBucket) => {
                const expanded = expandedRhythmBuckets[bucket.bucketKey] === true;
                return (
                  <div key={bucket.bucketKey} className="space-y-0.5">
                    <div className="mb-1 flex items-center justify-between px-2.5 text-[11px] font-semibold tracking-wide text-muted-foreground">
                      <span className="truncate">{bucket.label}</span>
                      <span className="ml-2 flex shrink-0 items-center gap-1.5">
                        {bucket.hasAttention && <span className="size-1.5 rounded-full bg-warning" />}
                        {bucket.totalCount}
                      </span>
                    </div>
                    {renderThreadRow(bucket.latest, { inRhythmBucket: true, resolveGoalTitle: true })}
                    {bucket.earlier.length > 0 && (
                      <div className="pl-3">
                        <button
                          type="button"
                          onClick={() => toggleBucket(bucket.bucketKey)}
                          className="flex items-center gap-1 px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          {expanded ? <ChevronDown className="size-2.5" /> : <ChevronRight className="size-2.5" />}
                          <span>更早 {bucket.earlier.length} 次 Session</span>
                        </button>
                        {expanded && (
                          <div className="space-y-0.5">
                            {bucket.earlier.map((t) => renderThreadRow(t))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="px-2.5 py-2 text-[11px] text-muted-foreground">暂无定时任务会话</div>
          ))}
          </>
        )}
      </div>
      <Dialog open={charterId !== null} onOpenChange={open => { if (!open) setCharterId(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>目标章程{charter && " · " + charter.title}</DialogTitle></DialogHeader>
          <DialogBody className="space-y-3 text-sm">
            {charter ? (
              <>
                <p className="text-muted-foreground">伙伴回答时会参考以下内容。修改章程只影响后续提问。</p>
                <dl className="space-y-2">
                  {[[ "目标说明", charter.objective ], [ "成功标准", charter.successCriteria ], [ "边界", charter.boundaries ]].map(([label, text]) => (
                    <div key={label}><dt className="font-medium">{label}</dt>
                      <dd className="whitespace-pre-wrap break-words">{text || "尚未填写"}</dd>
                    </div>
                  ))}
                </dl>
              </>
            ) : <p>找不到目标，请关闭后刷新重试。已有对话仍保留。</p>}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}
