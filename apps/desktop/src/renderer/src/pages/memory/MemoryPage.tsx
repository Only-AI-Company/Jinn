import { FolderOpen, RotateCcw, Save, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { MemoryHistory } from "@/components/domains/MemoryHistory";
import { MarkdownContent } from "@/components/ui/markdown-content";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { SearchInput } from "@/components/ui/search-input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { useAgentName } from "@/lib/useAgentName";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { parseResourceRef } from "@shared/resourceRefs";
import { useAppStore } from "@/store/useAppStore";
import { consumeMemoryView, saveMemoryView } from "@/store/viewMemory";
import { SemanticMemoryStatus } from "./SemanticMemoryStatus";
import { MemoryActiveEntries } from "./MemoryActiveEntries";
import { NotesTab } from "./NotesTab";
import { KnowledgeSourcesCard } from "./KnowledgeSourcesCard";
import { useActiveMemoryEntries } from "./useActiveMemoryEntries";
import type { NoteDraft, TopicNoteSummary } from "./types";
import type { MemoryEntry, MemoryMainView, MemorySearchHit, MemoryVersion } from "@shared/hostBridge";

const SEARCH_KIND_LABELS: Readonly<Record<MemorySearchHit["kind"], string>> = {
  memory: "长期记忆",
  knowledge: "知识文档",
  note: "主题笔记",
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

export function MemoryPage(): ReactElement {
  const createNewThread = useAppStore((s) => s.createNewThread);
  const focusResource = useAppStore((s) => s.focusResource);
  const resourceViews = useAppStore((s) => s.resourceViews);
  const resourceFocus = useAppStore((s) => s.resourceFocus);
  const clearResourceFocus = useAppStore((s) => s.clearResourceFocus);
  const config = useAppStore((s) => s.config);

  const agentName = useAgentName();
  // Slice 2 (recheck #2): the entries in force, as rows above the raw file editor. A `memory:`
  // reference names one of them, so the page can now select that entry instead of only switching tabs.
  const activeEntries = useActiveMemoryEntries();
  const { requestFocus: requestEntryFocus, reload: reloadActiveEntries } = activeEntries;
  // A reference that names an entry decides where the page lands; the position it was left at does not.
  const skipScrollRestoreRef = useRef(false);

  // Returning from another page (settings round trip included) resumes the tab, the search, and any
  // unsaved edit — at most once: the consumed draft expires, so a later background refresh can
  // never re-restore it over newer edits or over what was just saved (review P0).
  const restoredRef = useRef<ReturnType<typeof consumeMemoryView> | null>(null);
  restoredRef.current ??= consumeMemoryView();

  const [tab, setTab] = useState<"memory" | "notes" | "learning">(() => restoredRef.current?.tab ?? "memory");
  // Rework round 3 #1: the initial content comes from the consumed snapshot (not ""), so a
  // StrictMode unmount before load() completes writes the restored draft back, not "".
  const [content, setContent] = useState(() => restoredRef.current?.unsavedContent ?? "");
  const savedContentRef = useRef("");
  const loadedRef = useRef(false);
  const contentRef = useRef("");
  contentRef.current = content;
  const [approxTokens, setApproxTokens] = useState(0);
  const [handwritten, setHandwritten] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(restoredRef.current?.unsavedContent));
  const hasDraft = loadedRef.current && content !== savedContentRef.current;
  const [versions, setVersions] = useState<readonly MemoryVersion[]>([]);
  const [candidates, setCandidates] = useState<readonly MemoryEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [notes, setNotes] = useState<readonly TopicNoteSummary[]>([]);
  const [activeNote, setActiveNote] = useState<NoteDraft | null>(() => restoredRef.current?.activeNote ?? null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState(() => restoredRef.current?.searchQuery ?? "");
  const [searchHits, setSearchHits] = useState<readonly MemorySearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchSeq = useRef(0);
  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollRef = useRef<number>(restoredRef.current?.scrollRatio ?? 0);
  // Review #5: record the ratio while scrolling — the unmount cleanup cannot read the DOM.
  useEffect(() => {
    const el = scrollRootRef.current;
    if (!el) return;
    const onScroll = (): void => {
      const max = el.scrollHeight - el.clientHeight;
      restoredScrollRef.current = max > 0 ? el.scrollTop / max : 0;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const budgetWarning = config?.memoryTokenBudgetWarning ?? 2500;

  // Review P0 round 2: the save-on-leave effect must run EXACTLY ONCE — when this page truly
  // unmounts. With [tab, searchQuery, ...] as dependencies it also ran whenever the person typed
  // into the search box or switched tabs, snapshotting the then-current draft; a later load would
  // then resurrect that stale snapshot over newer edits and even over a completed save.
  const leavingStateRef = useRef({ tab, searchQuery, activeNote });
  leavingStateRef.current = { tab, searchQuery, activeNote };
  useEffect(
    () => () => {
      const leaving = leavingStateRef.current;
      const unsavedContent = loadedRef.current
        ? contentRef.current === savedContentRef.current
          ? null
          : contentRef.current
        : (restoredRef.current?.unsavedContent ?? (contentRef.current || null));
      saveMemoryView({
        tab: leaving.tab,
        searchQuery: leaving.searchQuery,
        unsavedContent,
        activeNote: leaving.activeNote,
        scrollRatio: restoredScrollRef.current,
      });
    },
    [],
  );

  // One-shot scroll restoration once the initial memory payload renders.
  const scrollRestoredRef = useRef(false);
  useEffect(() => {
    if (loading || scrollRestoredRef.current) return;
    scrollRestoredRef.current = true;
    // A reference that named an entry has already chosen where the page lands.
    if (skipScrollRestoreRef.current) return;
    const ratio = restoredScrollRef.current;
    if (ratio <= 0) return;
    const el = scrollRootRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = Math.min(ratio, 1) * max;
  }, [loading]);

  // Rework (review #2/#4): a citation or ⌘K hit pointing here must land on the RIGHT tab. A
  // `note:` topic opens the notes tab with that note loaded; a `memory:` entry opens the memory tab
  // and selects that entry, whose detail then opens where the list shows it.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const focusHandledRef = useRef<number>(0);
  useEffect(() => {
    if (!resourceFocus) return;
    const { nonce, ref } = resourceFocus;
    if (focusHandledRef.current === nonce) return;
    focusHandledRef.current = nonce;
    const parsed = parseResourceRef(ref);
    if (!parsed) {
      clearResourceFocus();
      return;
    }
    if (parsed.kind === "note") {
      setTab("notes");
      clearResourceFocus();
      void getJinnApi()
        ?.memory.readTopicNote(parsed.target)
        .then((text) => {
          if (!mountedRef.current || focusHandledRef.current !== nonce) return;
          if (text === null) {
            toast.info(`主题笔记「${parsed.target}」已不存在；引用本身没有改动。`);
            return;
          }
          setActiveNote({ topic: parsed.target, content: text, isNew: false });
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || focusHandledRef.current !== nonce) return;
          const detail = err instanceof Error && err.message ? err.message : "读取失败";
          toast.error(`没能打开主题笔记「${parsed.target}」（${detail}）。请稍后重试；本地笔记文件没有改动。`);
        });
    } else if (parsed.kind === "memory") {
      setTab("memory");
      skipScrollRestoreRef.current = true;
      requestEntryFocus(parsed.target);
      clearResourceFocus();
    } else {
      clearResourceFocus();
    }
  }, [resourceFocus, clearResourceFocus, requestEntryFocus]);

  // `quiet` reads again without the loading state; the page follows a change made elsewhere that way.
  const load = async (quiet = false): Promise<void> => {
    // On its own track: the structured list neither waits for the rest nor fails with it.
    void reloadActiveEntries();
    const api = getJinnApi();
    if (!api) {
      setLoading(false);
      return;
    }
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const [mem, topicList] = await Promise.all([
        api.memory.view(),
        api.memory.listTopicNotes(),
      ]);
      const restored = restoredRef.current;
      restoredRef.current = null;
      // On quiet background refresh, preserve unsaved local edits in the textarea instead of clobbering them.
      // A restored unsaved edit from a previous visit gets the same protection on the very first load.
      if (restored?.unsavedContent != null) {
        setContent(restored.unsavedContent);
        // The dirty-detection baseline is the file content, not "": this way a restored draft is
        // "unsaved" (contentRef ≠ savedContentRef), and clearing the editor is also recognized
        // as a deliberate change rather than silently overwritten by the next background refresh.
        savedContentRef.current = mem.content;
      } else if (!quiet || contentRef.current === savedContentRef.current) {
        setContent(mem.content);
        savedContentRef.current = mem.content;
      }
      loadedRef.current = true;
      setApproxTokens(mem.approxTokens);
      setHandwritten(mem.handwrittenContent ?? "");
      setVersions(mem.versions);
      setCandidates(mem.candidates);
      setNotes(topicList);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);
  // Something remembered, retracted or restored while the page is open — by the model in a conversation included.
  useDomainRevision(["memory"], () => load(true));

  // What was typed is searched after a short pause; a newer keystroke drops the older answer.
  useEffect(() => {
    const query = searchQuery.trim();
    const api = getJinnApi();
    const mine = ++searchSeq.current;
    if (!query || !api) {
      setSearchHits([]);
      setSearchError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      void api.memory
        .search(query, 8, "knowledge")
        .then((hits) => {
          if (mine !== searchSeq.current) return;
          setSearchHits(hits);
          setSearchError(null);
        })
        .catch((err: unknown) => {
          if (mine !== searchSeq.current) return;
          setSearchHits([]);
          setSearchError(err instanceof Error ? err.message : "搜索没有完成，请重试。");
        })
        .finally(() => {
          if (mine === searchSeq.current) setSearching(false);
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const handleSave = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setSaving(true);
    try {
      const res = await api.memory.saveMain(content);
      applyView(res);
      toast.success("已保存到 ~/.jinn/MEMORY.md（已保留为一个版本）");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "没能保存：编辑框里的内容还在。请再点一次保存；文件里是上一次保存的版本。");
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      setRestoring(true);
      const current = await api.memory.view();
      // The version whose content came before what is on screen. A restore makes a new version too,
      // and that one points past itself, so each click reaches a version further back instead of
      // flipping between the same two.
      const previous = current.versions[0]?.priorContentVersionId;
      if (!previous) {
        toast.info("还没有更早的版本可以恢复；当前记忆没有改动。");
        return;
      }
      const res = await api.memory.restoreVersion(previous);
      setContent(res.content);
      applyView(res);
      toast.success("已恢复上一版记忆；恢复前的内容保留在历史版本里。");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "没能恢复：当前记忆没有改动。请稍后再试；历史版本都还在。");
    } finally {
      setRestoring(false);
    }
  };

  /** The page shows the memory as the service now holds it. */
  const applyView = (view: MemoryMainView): void => {
    setContent(view.content);
    savedContentRef.current = view.content;
    setApproxTokens(view.approxTokens);
    setHandwritten(view.handwrittenContent ?? "");
    setVersions(view.versions);
    setCandidates(view.candidates);
    // Saving or restoring the file changes which entries are in force, so the rows follow it.
    void reloadActiveEntries();
  };

  const handleOpenNote = async (topic: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      const text = (await api.memory.readTopicNote(topic)) ?? "";
      setActiveNote({ topic, content: text, isNew: false });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "读取笔记失败，请重试。");
    }
  };

  const handleSaveNote = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !activeNote || !activeNote.topic.trim()) return;
    setSaving(true);
    try {
      await api.memory.writeTopicNote(activeNote.topic.trim(), activeNote.content);
      setNotes(await api.memory.listTopicNotes());
      setActiveNote(null);
      toast.success("主题笔记已保存");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存主题笔记失败");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteNote = (topic: string): void => {
    void getJinnApi()
      ?.memory.deleteTopicNote(topic)
      .then(async (deleted) => {
        if (!deleted) {
          toast.info(`笔记 ${topic} 已不存在，列表已刷新。`);
        } else {
          toast.success(`已删除笔记 ${topic}`);
        }
        setNotes(await getJinnApi()!.memory.listTopicNotes());
      })
      .catch((err: unknown) =>
        toast.error(err instanceof Error ? err.message : "删除失败，笔记保持不变，请重试。"),
      );
  };

  return (
    <PageShell scrollRef={scrollRootRef}>
      <PageHeader
        title="记忆"
        description="查看与更正本地长期认知、学习记录与主题笔记。"
        actions={
          <>
            <Button
              size="sm"
              variant="surface"
              shape="pill"
              onClick={() => useAppStore.getState().openSettingsTab("plugins")}
            >
              自动学习设置
            </Button>
            <Button
              size="sm"
              variant="default"
              shape="pill"
              onClick={() =>
                void createNewThread({
                  title: "教一条新规则",
                  seedDraft: "请帮我把下面这条经验规则更新到长期记忆：",
                })
              }
            >
              <Sparkles className="size-3.5" />
              在对话里教一条
            </Button>
          </>
        }
      />

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <Tabs value={tab} onValueChange={(v) => setTab(v as "memory" | "notes" | "learning")}>
              <TabsList>
                <TabsTrigger value="memory">关于我的长期记忆</TabsTrigger>
                <TabsTrigger value="learning">自动学习与活动</TabsTrigger>
                <TabsTrigger value="notes">主题笔记 ({notes.length})</TabsTrigger>
              </TabsList>
            </Tabs>
            <SearchInput
              wrapperClassName="min-w-[200px]"
              value={searchQuery}
              placeholder="搜索长期记忆、主题笔记及知识文档…"
              aria-label="搜索记忆和知识文档"
              onChange={(event) => setSearchQuery(event.target.value)}
              onClear={() => setSearchQuery("")}
            />
          </div>
          {searchQuery.trim() && (
            <div className="flex flex-col gap-1 rounded-2xl bg-surface-recessed/75 p-2">
              {searching ? (
                <p className="px-3 py-2 text-[12px] text-muted-foreground">搜索中…</p>
              ) : searchError ? (
                <p className="px-3 py-2 text-[12px] text-warning">搜索没有完成：{searchError}</p>
              ) : searchHits.length === 0 ? (
                <p className="px-3 py-2 text-[12px] text-muted-foreground">没有匹配的记忆、主题笔记或知识文档。</p>
              ) : (
                searchHits.map((hit) => {
                  const targetRef = hit.ref ?? (hit.kind === "inbox" || hit.kind === "artifact" || hit.kind === "thread" || hit.kind === "app" ? hit.path : undefined);
                  const navigable = Boolean(targetRef) || hit.kind === "memory";
                  const cached = targetRef ? resourceViews[targetRef] : undefined;
                  const detailLine = cached?.detail ?? hit.snippet;
                  const onHitClick = (): void => {
                    if (targetRef) void focusResource(targetRef);
                    else if (hit.kind === "memory") setTab("memory");
                  };
                  return (
                    <div
                      key={hit.path}
                      onClick={navigable ? onHitClick : undefined}
                      className={
                        navigable
                          ? "cursor-pointer rounded-xl px-3 py-2 transition-colors hover:bg-background/85"
                          : "rounded-xl px-3 py-2"
                      }
                    >
                      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        <Badge variant="neutral">{SEARCH_KIND_LABELS[hit.kind]}</Badge>
                        <span className="truncate font-medium text-foreground">{hit.title}</span>
                        <span className="ml-auto max-w-[55%] truncate font-mono text-[10px]">{hit.path}</span>
                      </div>
                      <p className="mt-1 text-[12px] text-muted-foreground">{detailLine}</p>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        <KnowledgeSourcesCard />

        {error && (
          <ErrorBanner
            whatHappened={`读取记忆失败：${error}`}
            whatToDo="请点击重试。"
            whatIsSafe="~/.jinn 目录下的本地文件未被修改。"
            onRetry={() => void load()}
          />
        )}

        {tab === "learning" ? <SemanticMemoryStatus /> : loading ? (
          <div className="py-12 text-center text-[13px] text-muted-foreground">加载中...</div>
        ) : tab === "memory" ? (
          <div className="flex flex-col gap-3">
            <MemoryActiveEntries
              read={activeEntries.read}
              onRetry={activeEntries.reload}
              focus={activeEntries.focus}
              onFocusHandled={activeEntries.clearFocus}
              busy={historyBusy || saving || restoring || hasDraft}
              onChanged={async () => { applyView(await getJinnApi()!.memory.view()); }}
            />
            {handwritten && !advancedOpen && (
              <section className="space-y-2 rounded-2xl bg-surface-recessed/70 p-4">
                <h3 className="text-[13px] font-semibold tracking-tight">其他长期记忆</h3>
                <MarkdownContent content={handwritten} className="text-[13px] leading-relaxed [overflow-wrap:anywhere]" />
                <Button size="xs" variant="ghost" className="rounded-full" onClick={() => setAdvancedOpen(true)}>编辑已有内容</Button>
              </section>
            )}
            <MemoryHistory
              versions={versions}
              candidates={candidates}
              busy={historyBusy || saving || restoring || hasDraft}
              onChanged={async () => {
                setHistoryBusy(true);
                try { applyView(await getJinnApi()!.memory.view()); }
                finally { setHistoryBusy(false); }
              }}
            />
            <section className="rounded-2xl bg-surface-recessed/70 p-4">
              <Button size="sm" variant="ghost" className="rounded-full" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen(open => !open)}>
                {advancedOpen ? "收起高级编辑" : "高级编辑（原始记忆文件）"}{hasDraft ? " · 有未保存修改" : ""}
              </Button>
              {advancedOpen && <div className="mt-3 flex flex-col gap-3">
              <p className="text-xs text-muted-foreground">仅在需要维护原有手写内容时使用。保存会生成历史版本；请先保存或放弃草稿，再更正其他记忆。</p>
              <div className="flex items-center justify-between gap-2"><h3 className="text-[13px] font-semibold">原始文件编辑（MEMORY.md）</h3><Button size="xs" variant="ghost" onClick={() => void getJinnApi()?.memory.openHomeDir()}><FolderOpen className="size-3.5" />打开记忆目录</Button></div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground">当前规模：约 {approxTokens} tokens</span>
                  {approxTokens > budgetWarning && (
                    <Badge variant="warning">建议精简至 {budgetWarning} tokens 内，长资料拆到「主题笔记」</Badge>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="ghost" disabled={restoring} onClick={() => void handleRestore()}>
                    <RotateCcw className="size-3.5" />
                    恢复上一版
                  </Button>
                  <Button size="sm" variant="default" disabled={saving || error !== null} onClick={() => void handleSave()}>
                    <Save className="size-3.5" />
                    保存修改
                  </Button>
                </div>
              </div>
              <Textarea
                rows={18}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="font-mono text-xs"
              />
              {hasDraft && <Button size="sm" variant="ghost" onClick={() => setContent(savedContentRef.current)}>放弃未保存修改</Button>}
              </div>}
            </section>
          </div>
        ) : (
          <NotesTab
            notes={notes}
            activeNote={activeNote}
            saving={saving}
            onActiveNoteChange={setActiveNote}
            onOpenNote={(topic) => void handleOpenNote(topic)}
            onSaveNote={() => void handleSaveNote()}
            onDeleteNote={handleDeleteNote}
          />
        )}
    </PageShell>
  );
}
