import { Command } from "cmdk";
import { Plus } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import type { MemorySearchHit } from "@shared/hostBridge";
import { Badge } from "@/components/ui/badge";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { formatPartnerRuntime } from "@/lib/labels";
import { displayThreadTitle } from "@/lib/draftReferences";
import { getJinnApi } from "@/lib/bridge";
import { CURRENT_CHAT_SHORTCUT, PAGE_LABELS, PRIMARY_NAVIGATION, SETTINGS_NAVIGATION } from "@/lib/navigation";
import { useAppStore } from "@/store/useAppStore";

const SEARCH_KIND_LABELS: Readonly<Record<MemorySearchHit["kind"], string>> = {
  memory: "记忆",
  knowledge: "知识文档",
  note: "笔记",
  skill: "技能",
  inbox: "收件箱",
  artifact: "产物",
  thread: "对话",
  task: "任务",
  goal: "目标",
  asset: "资产",
  partner: "伙伴",
  rhythm: "定时任务",
  app: "轻应用",
};

/** The static page destinations, filtered by hand when `shouldFilter` is off (review #4). */
const NAV_ITEMS = [
  ...[...PRIMARY_NAVIGATION, SETTINGS_NAVIGATION].map(item => ({
    id: item.id, label: PAGE_LABELS[item.id], icon: <item.icon className="h-4 w-4" />,
  })),
  { id: CURRENT_CHAT_SHORTCUT.id, label: CURRENT_CHAT_SHORTCUT.label, icon: <CURRENT_CHAT_SHORTCUT.icon className="h-4 w-4" /> },
];

function matchesThread(title: string, partnerName: string, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  return !trimmed || `${title} ${partnerName}`.toLowerCase().includes(trimmed);
}

function matchesNav(label: string, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  return !trimmed || label.toLowerCase().includes(trimmed);
}

/**
 * Global ⌘K Command Palette wired into Overlay Guard so native Electron WebContentsView
 * never covers the modal on macOS.
 */
export function CommandPalette(): ReactElement | null {
  const open = useAppStore((s) => s.commandOpen);
  const setCommandOpen = useAppStore((s) => s.setCommandOpen);
  const setPage = useAppStore((s) => s.setPage);
  const setActiveThread = useAppStore((s) => s.setActiveThread);
  const createNewThread = useAppStore((s) => s.createNewThread);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const threads = useAppStore((s) => s.threads);
  const partners = useAppStore((s) => s.partners);

  // Rollout 09 + rework #4: what is typed also searches the local knowledge index — the same
  // local search the memory page uses, never a remote call. A searching state covers the debounce.
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<readonly MemorySearchHit[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  useOverlayGuard(open);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandOpen(!useAppStore.getState().commandOpen);
      } else if (e.key === "Escape" && useAppStore.getState().commandOpen) {
        setCommandOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setCommandOpen]);

  // Closed palette forgets its search; a new open starts clean.
  useEffect(() => {
    if (!open) {
      setSearch("");
      setHits([]);
      setSearchError(null);
      setSearching(false);
    }
  }, [open]);

  useEffect(() => {
    const query = search.trim();
    const api = getJinnApi();
    if (!query || !api || typeof api.memory?.search !== "function") {
      setHits([]);
      setSearchError(null);
      setSearching(false);
      return;
    }
    let alive = true;
    setHits([]);
    setSearchError(null);
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api.memory
        .search(query, 6)
        .then((results) => {
          if (!alive) return;
          setHits(results);
          setSearchError(null);
          setSearching(false);
        })
        .catch((err: unknown) => {
          if (!alive) return;
          setHits([]);
          setSearchError(err instanceof Error ? err.message : "搜索没有完成");
          setSearching(false);
        });
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [search]);

  if (!open) return null;

  const trimmedSearch = search.trim();
  const filteredNavItems = NAV_ITEMS.filter((item) => (item.id !== "chat" || activeThreadId !== null) && matchesNav(item.label, search));
  const showNewThread = !trimmedSearch || matchesNav("新建对话", search);
  const directChatPartners = partners
    .filter((p) => p.role !== "boss" && p.enabled)
    .filter((p) => !trimmedSearch || matchesNav(`直接对话 ${p.name}`, search) || matchesNav(p.name, search));
  const filteredThreads = threads
    .slice(0, 12)
    .map((t) => ({ thread: t, partnerName: partners.find((p) => p.id === t.partnerId)?.name ?? "助手" }))
    .filter(({ thread, partnerName }) => matchesThread(displayThreadTitle(thread.title, partners), partnerName, search));

  const openHit = (hit: MemorySearchHit): void => {
    setCommandOpen(false);
    if (hit.ref) {
      void useAppStore.getState().focusResource(hit.ref);
    } else if (hit.kind === "memory") {
      setPage("memory");
    } else {
      void useAppStore.getState().focusResource(hit.path);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-24 backdrop-blur-xs"
      onMouseDown={() => setCommandOpen(false)}
    >
      <div
        role="dialog"
        aria-label="全局快速跳转"
        className="w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--popover)] text-[var(--popover-foreground)] shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <Command label="全局搜索" shouldFilter={false}>
          <Command.Input
            autoFocus
            value={search}
            onValueChange={setSearch}
            placeholder="搜索对话、页面、操作与记忆资料..."
            className="h-11 w-full border-b border-[var(--border)] bg-transparent px-4 text-[13px] outline-none placeholder:text-[var(--muted-foreground)]"
          />
          <Command.List className="max-h-80 overflow-y-auto p-2">
            <Command.Empty className="py-6 text-center text-[12px] text-[var(--muted-foreground)]">
              没有匹配结果
            </Command.Empty>

            {/* Review #4 round 2: while searching, the local-knowledge hits lead the list — the
                default selected item (Enter) is then a real hit, never「新建对话」. */}
            {trimmedSearch && (
              <Command.Group
                heading="记忆与资料"
                className="px-1 py-1 text-[11px] text-[var(--muted-foreground)]"
              >
                {searchError ? (
                  <div className="px-2.5 py-2 text-[12px] text-[var(--muted-foreground)]">
                    本地搜索没有完成：{searchError}。可以直接重试；页面跳转不受影响。
                  </div>
                ) : searching ? (
                  <div className="px-2.5 py-2 text-[12px] text-[var(--muted-foreground)]">搜索中…</div>
                ) : hits.length === 0 ? (
                  <div className="px-2.5 py-2 text-[12px] text-[var(--muted-foreground)]">本地资料里没有匹配的条目。</div>
                ) : (
                  hits.map((hit) => (
                    <Command.Item
                      key={hit.path}
                      value={`${hit.ref ?? hit.path} ${hit.title} ${hit.snippet} ${SEARCH_KIND_LABELS[hit.kind]}`}
                      onSelect={() => openHit(hit)}
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-[var(--foreground)] aria-selected:bg-[var(--accent)]"
                    >
                      <Badge variant="neutral">{SEARCH_KIND_LABELS[hit.kind]}</Badge>
                      <span className="min-w-0 flex-1 truncate">{hit.title}</span>
                    </Command.Item>
                  ))
                )}
              </Command.Group>
            )}

            {(filteredNavItems.length > 0 || showNewThread) && (
              <Command.Group heading="快速跳转" className="px-1 py-1 text-[11px] text-[var(--muted-foreground)]">
                {filteredNavItems.map((item) => (
                  <Command.Item
                    key={item.id}
                    onSelect={() => {
                      if (item.id === "chat" && activeThreadId) setActiveThread(activeThreadId);
                      else setPage(item.id);
                      setCommandOpen(false);
                    }}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-[var(--foreground)] aria-selected:bg-[var(--accent)]"
                  >
                    {item.icon} {item.label}
                  </Command.Item>
                ))}
                {/* While searching,「新建对话」 only shows when the query actually matches it so it
                    never hijacks Enter on a knowledge hit (review #4). */}
                {showNewThread && (
                  <Command.Item
                    onSelect={() => {
                      setCommandOpen(false);
                      void createNewThread();
                    }}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-[var(--foreground)] aria-selected:bg-[var(--accent)]"
                  >
                    <Plus className="h-4 w-4" /> 新建对话
                  </Command.Item>
                )}
              </Command.Group>
            )}

            {directChatPartners.length > 0 && (
              <Command.Group heading="伙伴直接对话" className="mt-1 px-1 py-1 text-[11px] text-[var(--muted-foreground)]">
                {directChatPartners.map((partner) => (
                  <Command.Item
                    key={partner.id}
                    onSelect={() => {
                      setCommandOpen(false);
                      void createNewThread({
                        partnerId: partner.id,
                        title: partner.name,
                        ...(partner.defaultCwd?.trim() ? { workspacePath: partner.defaultCwd.trim() } : {}),
                      });
                    }}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-[13px] text-[var(--foreground)] aria-selected:bg-[var(--accent)]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <OwlAvatar avatar={partner.avatar} size="xs" />
                      <span className="truncate">直接对话 · {partner.name}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {formatPartnerRuntime(partner.runtime)}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {filteredThreads.length > 0 && (
              <Command.Group heading="最近对话" className="mt-1 px-1 py-1 text-[11px] text-[var(--muted-foreground)]">
                {filteredThreads.map(({ thread, partnerName }) => (
                  <Command.Item
                    key={thread.id}
                    onSelect={() => {
                      setActiveThread(thread.id);
                      setCommandOpen(false);
                    }}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-[13px] text-[var(--foreground)] aria-selected:bg-[var(--accent)]"
                  >
                    <span className="truncate">{displayThreadTitle(thread.title, partners)}</span>
                    <span className="text-[11px] text-muted-foreground">{partnerName}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

          </Command.List>
        </Command>
      </div>
    </div>
  );
}
