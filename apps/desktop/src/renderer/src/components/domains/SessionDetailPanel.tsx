import { Inbox, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { ChatStreamEvent } from "@shared/chatStream";
import type { ThreadContextSummaryView } from "@shared/contextSummary";
import type { InboxItemRecord, ManagedExtensionInfo } from "@shared/domain";
import type { InboxSourceStatus, MemoryEntry } from "@shared/hostBridge";
import type { JinnDesktopApi } from "@shared/ipc";
import { formatResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { SessionContextSections } from "@/components/domains/SessionContextSections";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";

/** Everything one reading of the panel holds, kept with the conversation it was read for. */
interface PanelSnapshot {
  readonly threadId: string;
  readonly items: readonly InboxItemRecord[];
  readonly sources: readonly InboxSourceStatus[];
  // Rollout 05b: the thread's current context summary; absence (before the first assembly) is normal.
  readonly summary: ThreadContextSummaryView | null;
  readonly summaryUnavailable: boolean;
  // Rollout rework #3: the memory entries in force, named and linked per the confirmed design.
  readonly memoryEntries: readonly MemoryEntry[];
  readonly memoryAvailable: boolean;
  readonly extensions: readonly ManagedExtensionInfo[];
}

/** A reading that failed, and the conversation it was for. */
interface PanelFailure {
  readonly threadId: string;
  readonly message: string;
}

/** How often, and how many times, the panel looks for the assembly a turn just started. */
const ASSEMBLY_LOOK_INTERVAL_MS = 200;
const ASSEMBLY_LOOK_TRIES = 25;

const INBOX_STATUS_LABEL: Readonly<Record<InboxItemRecord["status"], string>> = {
  unread: "待处理",
  // Same word the inbox list uses (review #7): the panel must not invent its own status names.
  processed: "已处理",
  archived: "已归档",
};

interface SessionDetailPanelProps {
  readonly threadId: string;
  readonly onClose: () => void;
}

/**
 * Whether one stream event proves the engine has finished assembling this turn's context: it is
 * already answering, or a tool has run. The `waiting_model` notice does not — the runner sends one
 * as a turn begins, BEFORE it hands the turn to the engine, so that one can come ahead of the
 * assembly.
 */
export function provesAssembly(event: ChatStreamEvent): boolean {
  switch (event.type) {
    case "text_delta":
    case "tool_start":
    case "tool_end":
      return true;
    case "activity":
      return event.phase !== "waiting_model";
    default:
      return false;
  }
}

/**
 * Whether a summary read is the assembly a turn produced, rather than the one the turn began with.
 * No summary at all is never fresh: a conversation's first assembly is still on its way.
 */
export function isFreshAssembly(updatedAt: string | undefined, updatedAtWhenTheTurnBegan: string | undefined): boolean {
  return updatedAt !== undefined && updatedAt !== updatedAtWhenTheTurnBegan;
}

/**
 * One reading of everything the panel shows. The summary and the memory entries degrade on their
 * own (absence is normal; a failed read is said in its own section), and so does the extension
 * listing: without it the panel has no extension group to show, and nothing else changes.
 */
async function readPanel(api: JinnDesktopApi | undefined, threadId: string): Promise<PanelSnapshot> {
  if (!api) {
    return {
      threadId,
      items: [],
      sources: [],
      summary: null,
      summaryUnavailable: false,
      memoryEntries: [],
      memoryAvailable: true,
      extensions: [],
    };
  }
  // Rollout rework #2: this thread's OWN items across all statuses (never "newest 100 global"),
  // plus the current summary, the memory entries in force, and the install listing — one read each
  // per refresh.
  const [items, sources, summaryResult, entriesResult, extensions] = await Promise.all([
    api.inbox.listByThread(threadId),
    api.inbox.listSources().catch(() => []),
    // Absence of a summary is a normal state (before the first assembly), not an error.
    typeof api.chat.getContextSummary === "function"
      ? api.chat.getContextSummary(threadId).then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const, value: null }),
        )
      : Promise.resolve({ ok: false as const, value: null }),
    typeof api.memory.activeEntries === "function"
      ? api.memory.activeEntries().then(
          (entries) => ({ ok: true as const, entries }),
          () => ({ ok: false as const, entries: [] }),
        )
      : Promise.resolve({ ok: false as const, entries: [] }),
    api.settings.listExtensions().catch((err: unknown) => {
      // Said, not hidden: the panel goes on without the group, and the log says why it is missing.
      console.warn(`[Jinn Session Detail] extensions not read: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }),
  ]);
  return {
    threadId,
    items,
    sources,
    summary: summaryResult.value,
    summaryUnavailable: !summaryResult.ok,
    memoryEntries: entriesResult.entries,
    memoryAvailable: entriesResult.ok,
    extensions,
  };
}

/**
 * The read-only right-side session detail (rollout batch 04): what this conversation is tied to in
 * the inbox, resolved through the existing IPC and reference routes. It writes nothing and calls no
 * model; Esc closes it before anything underneath (⌘K included) sees the key.
 *
 * No Overlay Guard on purpose: the panel lives inside the chat column and never covers the
 * workbench's native browser view, so freezing it would only interrupt an agent mid-action.
 */
export function SessionDetailPanel({ threadId, onClose }: SessionDetailPanelProps): ReactElement {
  // What was last read, and for which conversation: a reading belongs to the conversation it was
  // read for, so switching conversations never shows the previous one's items, not even for a frame.
  const [snapshot, setSnapshot] = useState<PanelSnapshot | null>(null);
  const [failure, setFailure] = useState<PanelFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const focusResource = useAppStore((s) => s.focusResource);

  const shown = snapshot?.threadId === threadId ? snapshot : null;
  const failed = failure?.threadId === threadId ? failure : null;
  const stampRef = useRef<string | undefined>(undefined);
  stampRef.current = shown?.summary?.updatedAt;

  useEffect(() => {
    // Layered Escape: only close this panel when no higher surface (⌘K, dialog, menu, side chat)
    // is currently open above it; otherwise let that top layer consume Escape first.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (useAppStore.getState().commandOpen) return;
      const higherLayer = document.querySelector(
        '[role="dialog"], [data-slot="dialog-content"], [data-slot="select-content"], [data-slot="dropdown-menu-content"], [aria-label="支线对话"]',
      );
      if (higherLayer) return;
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, { capture: true });
    return () => document.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [onClose]);

  // One read per refresh. The first read of a conversation shows the loading line; every later one
  // is quiet — what is on screen stays until the new reading replaces it in place.
  useEffect(() => {
    let disposed = false;
    // Each read starts with nothing failed: the loading line (or the quiet wait) stands in for a
    // banner left by the read before, and the banner comes back only if this read fails too.
    setFailure((current) => (current?.threadId === threadId ? null : current));
    void readPanel(getJinnApi(), threadId).then(
      (next) => {
        if (disposed) return;
        setSnapshot(next);
      },
      (err: unknown) => {
        // A read that lands after this panel instance was replaced belongs to the newer attempt.
        if (disposed) return;
        setFailure({ threadId, message: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => {
      disposed = true;
    };
  }, [threadId, attempt]);

  // Review #2: the panel follows what the conversation does. A finished turn re-reads everything (a
  // new assembly may have replaced the summary, the run may have filed or linked an inbox item); a
  // memory change re-reads the entries.
  //
  // Recheck #2: the assembly is recorded when a turn STARTS, long before its reply ends, and the
  // panel was still saying「尚未完成首次组装」while the summary already held its sections. Reading
  // on the turn's first event is a race the panel can lose (see `provesAssembly`), so from
  // `turn_start` it looks at the summary alone until that is no longer the one the turn began with,
  // then refreshes quietly once. Once the model is answering the assembly is over for certain: that
  // reads once more if the look had not found it. The look is bounded — a turn that assembles
  // nothing keeps what is shown, and the read at the end of the turn still follows.
  useEffect(() => {
    const api = getJinnApi();
    if (!api) return;
    // Absent on an older bridge: then the first answer and the end of the turn still refresh.
    const readSummary = typeof api.chat.getContextSummary === "function" ? api.chat.getContextSummary.bind(api.chat) : null;
    let alive = true;
    let timer: number | undefined;
    let looking = false;
    let lookId = 0;
    let looks = 0;
    let stampWhenTheTurnBegan: string | undefined;
    let refreshedSinceTurnBegan = true;

    const stopLooking = (): void => {
      looking = false;
      lookId += 1;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
    };
    const refresh = (): void => setAttempt((n) => n + 1);
    const refreshMidTurn = (): void => {
      stopLooking();
      refreshedSinceTurnBegan = true;
      refresh();
    };
    const look = (): void => {
      if (!readSummary) return;
      const mine = lookId;
      void readSummary(threadId).then(
        (value) => {
          // Stopped meanwhile (the turn ended, the model began to answer, the panel closed), or a
          // newer turn is the one being looked for now: this answer belongs to neither.
          if (!alive || !looking || mine !== lookId) return;
          if (isFreshAssembly(value?.updatedAt, stampWhenTheTurnBegan)) {
            refreshMidTurn();
          } else if (looks < ASSEMBLY_LOOK_TRIES) {
            looks += 1;
            timer = window.setTimeout(look, ASSEMBLY_LOOK_INTERVAL_MS);
          } else {
            stopLooking();
          }
        },
        // A look that fails decides nothing: the read at the end of the turn says what went wrong.
        () => {
          if (alive && mine === lookId) stopLooking();
        },
      );
    };
    const onChatEvent = (event: ChatStreamEvent): void => {
      if (!alive || event.threadId !== threadId) return;
      if (event.type === "turn_start") {
        stopLooking();
        looks = 0;
        stampWhenTheTurnBegan = stampRef.current;
        refreshedSinceTurnBegan = false;
        looking = true;
        look();
        return;
      }
      if (event.type === "turn_end") {
        stopLooking();
        refreshedSinceTurnBegan = true;
        refresh();
        return;
      }
      if (!refreshedSinceTurnBegan && provesAssembly(event)) refreshMidTurn();
    };
    const unsubChat = api.chat.onEvent(onChatEvent);
    const unsubMemory = api.onDomainChanged((domain) => {
      if (alive && domain === "memory") refresh();
    });
    return () => {
      alive = false;
      stopLooking();
      unsubChat();
      unsubMemory();
    };
  }, [threadId]);

  return (
    <aside
      role="complementary"
      aria-label="会话详情"
      className="absolute top-12 right-4 z-40 flex max-h-[calc(100%-4rem)] w-[360px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-raised"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Inbox className="size-4 text-muted-foreground" aria-hidden />
          <h2 className="text-[13px] font-semibold">会话详情</h2>
        </div>
        <Button variant="ghost" size="icon-xs" aria-label="关闭会话详情" title="关闭（Esc）" onClick={onClose}>
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {shown === null ? (
          failed ? (
            <ErrorBanner
              whatHappened={`读取会话详情失败：${failed.message}`}
              whatToDo="请点击重试；关闭面板可继续正常对话。"
              whatIsSafe="只读展示，对话与收件箱数据都没有改动。"
              onRetry={() => setAttempt((n) => n + 1)}
            />
          ) : (
            <p className="py-8 text-center text-xs text-muted-foreground">正在读取会话详情…</p>
          )
        ) : (
          <>
            {/* A refresh that failed keeps the previous reading on screen and says so above it. */}
            {failed && (
              <div className="mb-3">
                <ErrorBanner
                  whatHappened={`没能刷新会话详情：${failed.message}`}
                  whatToDo="显示的是上一次读到的内容；可以点重试，或关闭面板继续对话。"
                  whatIsSafe="只读展示，对话与收件箱数据都没有改动。"
                  onRetry={() => setAttempt((n) => n + 1)}
                />
              </div>
            )}
            {/* Rollout 05b/05c + rework: what this assembly was built from, the memory entries in
                force (named and linked), the packages that provided its tools, and this thread's
                own inbox items. */}
            <SessionContextSections
              summary={shown.summary}
              summaryUnavailable={shown.summaryUnavailable}
              memoryEntries={shown.memoryEntries}
              memoryAvailable={shown.memoryAvailable}
              onRetryMemory={() => setAttempt((n) => n + 1)}
              extensions={shown.extensions}
            />

            {shown.items.length > 0 && <p className="mt-4 mb-2 text-[12px] font-medium text-muted-foreground">关联的收件箱条目</p>}
            {shown.items.length === 0 ? null : (
            <ul className="flex flex-col gap-2">
              {shown.items.map((item) => {
                const source = shown.sources.find((entry) => entry.sourceExtensionId === item.sourceExtensionId);
                const sourceName = item.sourceExtensionId === "manual" ? "手动录入" : (source?.name ?? item.sourceExtensionId);
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-resource-ref={formatResourceRef({ kind: "inbox", target: item.id })}
                      onClick={() => void focusResource(formatResourceRef({ kind: "inbox", target: item.id }))}
                      className="flex w-full cursor-pointer flex-col gap-1 rounded-lg border border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/50"
                    >
                      <span className="flex w-full items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{item.title}</span>
                        <Badge variant={item.status === "unread" ? "accent" : "neutral"} className="shrink-0">
                          {INBOX_STATUS_LABEL[item.status]}
                        </Badge>
                      </span>
                      <span className="truncate text-[11px] text-muted-foreground">来源：{sourceName}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            )}
          </>
        )}
      </div>


    </aside>
  );
}
