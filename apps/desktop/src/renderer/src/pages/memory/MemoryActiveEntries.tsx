import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { MemoryEntry, MemoryEntryKind } from "@shared/hostBridge";
import { formatResourceRef } from "@shared/resourceRefs";
import { memoryEntryMeta, memoryKindLabel } from "@/components/domains/SessionContextSections";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";
import { MemoryEntryDetail } from "./MemoryEntryDetail";
import type { EntriesRead, MemoryEntryFocus } from "./useActiveMemoryEntries";

type EntryFilter = "all" | MemoryEntryKind;

const FILTERS: readonly { readonly value: EntryFilter; readonly label: string }[] = [
  { value: "all", label: "全部" },
  { value: "rule", label: "规则" },
  { value: "preference", label: "偏好" },
  { value: "fact", label: "事实" },
  { value: "workflow", label: "流程" },
  { value: "contact", label: "联系人" },
];

/** Surfaces that sit above this page when open: Escape is theirs first. */
const SURFACE_ABOVE =
  '[role="dialog"], [data-slot="dialog-content"], [data-slot="select-content"], [data-slot="dropdown-menu-content"]';

const NO_ENTRIES: readonly MemoryEntry[] = [];

interface MemoryActiveEntriesProps {
  /** Null until the first reading answered. */
  readonly read: EntriesRead | null;
  readonly onRetry: () => void;
  /** What a reference click resolved to; cleared here once it has been acted on. */
  readonly focus: MemoryEntryFocus | null;
  readonly onFocusHandled: () => void;
  readonly busy: boolean;
  readonly onChanged: () => Promise<void>;
}

/** Memory entries expand in place at every window size, without an empty detail column. */
export function MemoryActiveEntries({ read, onRetry, focus, onFocusHandled, busy, onChanged }: MemoryActiveEntriesProps): ReactElement {
  const headingId = useId();
  const agentName = useAgentName();
  const focusResource = useAppStore((s) => s.focusResource);
  const [filter, setFilter] = useState<EntryFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Counts the reference clicks: the same entry can be pointed at twice.
  const [revealCount, setRevealCount] = useState(0);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());

  const entries = read?.entries ?? NO_ENTRIES;
  const visible = filter === "all" ? entries : entries.filter((entry) => entry.kind === filter);
  const selected = entries.find((entry) => entry.id === selectedId) ?? null;

  // A selection belongs to the rows on screen: the entry was retracted or archived elsewhere, or
  // the filter just chosen hides it.
  useEffect(() => {
    if (selectedId !== null && !visible.some((entry) => entry.id === selectedId)) setSelectedId(null);
  }, [visible, selectedId]);

  // A reference click names one entry: show it whatever filter was last used. One that is no longer
  // in force is said out loud — dropping the click would leave no trace of where it went.
  useEffect(() => {
    if (!focus) return;
    if (focus.found) {
      setFilter("all");
      setSelectedId(focus.entryId);
      setRevealCount((count) => count + 1);
    } else {
      toast.info("这条记忆已不在当前生效列表中；引用本身没有改动。");
    }
    onFocusHandled();
  }, [focus, onFocusHandled]);

  // The expanded row includes its detail; scroll the complete row into view.
  useEffect(() => {
    if (selectedId === null) return;
    const frame = window.requestAnimationFrame(() => {
      const target = rowRefs.current.get(selectedId);
      target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedId, revealCount]);

  // Closing, by the key or by the button, hands the focus back to the row the detail was opened from.
  const closeDetail = useCallback((): void => {
    const row = selectedId === null ? undefined : rowRefs.current.get(selectedId);
    setSelectedId(null);
    row?.querySelector("button")?.focus();
  }, [selectedId]);

  // Escape closes the detail first; a surface open above it (⌘K, a dialog, a menu) keeps the key.
  useEffect(() => {
    if (selectedId === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (useAppStore.getState().commandOpen) return;
      if (document.querySelector(SURFACE_ABOVE)) return;
      event.stopImmediatePropagation();
      closeDetail();
    };
    document.addEventListener("keydown", onKeyDown, { capture: true });
    return () => document.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [selectedId, closeDetail]);

  const rememberRow = (entryId: string) => (row: HTMLLIElement | null) => {
    if (row) rowRefs.current.set(entryId, row);
    else rowRefs.current.delete(entryId);
  };

  const detail = selected ? (
    <div>
      <MemoryEntryDetail
        key={selected.id}
        entry={selected}
        busy={busy}
        onChanged={onChanged}
        onClose={closeDetail}
        onOpenSource={(threadId) => void focusResource(formatResourceRef({ kind: "thread", target: threadId }))}
      />
    </div>
  ) : null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id={headingId} className="text-[13px] font-semibold">
          当前生效记忆
        </h3>
        {read && read.ok && (
          <span className="text-[11px] tabular-nums text-muted-foreground">逐条记录 {entries.length} 条</span>
        )}
      </div>

      {read?.ok === false && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {entries.length > 0
              ? "刚才没能刷新这份列表，显示的是上一次读到的内容；可以重试。"
              : "暂时读不到当前生效的记忆条目；可以重试。"}
            下方的编辑区、待确认与历史版本不受影响。
          </span>
          <Button size="xs" variant="ghost" onClick={onRetry}>
            重试
          </Button>
        </div>
      )}

      {read === null ? (
        <p className="py-3 text-xs text-muted-foreground">正在读取生效的记忆条目…</p>
      ) : entries.length === 0 ? (
        read.ok && (
          // Only entries are listed here. Text the person writes straight into the file holds just
          // as much, so an empty list must not read as "nothing is remembered".
          <p className="rounded-2xl bg-surface-recessed/65 px-5 py-8 text-center text-xs leading-relaxed text-muted-foreground">
            还没有逐条登记的记忆。在对话里让 {agentName}
            「记住」一条，它就会出现在这里。已有手写记忆仍然生效，在「其他长期记忆」中查看。
          </p>
        )
      ) : (
        <div className="flex flex-col gap-3">
          <div className="min-w-0">
            <div role="group" aria-label="按类型筛选" className="inline-flex flex-wrap items-center gap-1 rounded-full bg-surface-recessed p-1">
              {FILTERS.map(({ value, label }) => {
                const active = filter === value;
                const count = value === "all" ? entries.length : entries.filter((entry) => entry.kind === value).length;
                return (
                  <Button
                    key={value}
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-pressed={active}
                    aria-label={value === "all" ? `全部类型（${count} 条）` : `只看${label}（${count} 条）`}
                    onClick={() => setFilter(value)}
                    className={cn(
                      "h-6.5 rounded-full px-2.5 text-[11.5px]",
                      active ? "bg-background font-medium text-foreground shadow-2xs hover:bg-background" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                    <span className="tabular-nums opacity-70">{count}</span>
                  </Button>
                );
              })}
            </div>
            {visible.length === 0 && filter !== "all" ? (
              <p className="mt-3 rounded-2xl bg-surface-recessed/65 py-8 text-center text-xs text-muted-foreground">
                没有「{memoryKindLabel(filter)}」类的生效记忆。
              </p>
            ) : (
              <ul className="mt-3 flex flex-col gap-1.5 rounded-2xl bg-surface-recessed/70 p-2">
                {visible.map((entry) => {
                  const isSelected = entry.id === selectedId;
                  return (
                    <li key={entry.id} ref={rememberRow(entry.id)} className="rounded-xl">
                      <Button
                        type="button"
                        variant="ghost"
                        size="row"
                        data-resource-ref={formatResourceRef({ kind: "memory", target: entry.id })}
                        aria-current={isSelected ? "true" : undefined}
                        aria-expanded={isSelected}
                        onClick={() => setSelectedId(isSelected ? null : entry.id)}
                        className={cn(
                          "rounded-xl px-3 py-2.5",
                          isSelected ? "bg-background shadow-2xs hover:bg-background" : "hover:bg-background/70",
                        )}
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className={cn("truncate text-[13px] font-medium", isSelected ? "text-primary" : "text-foreground")}>
                            {entry.content}
                          </div>
                          <div className="truncate text-[11px] text-muted-foreground">{memoryEntryMeta(entry)}</div>
                        </div>
                        <ChevronRight className={cn("size-4 shrink-0 transition-transform", isSelected ? "rotate-90 text-primary" : "text-muted-foreground")} />
                      </Button>
                      {isSelected && <div className="px-3.5 pb-3">{detail}</div>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

        </div>
      )}
    </section>
  );
}
