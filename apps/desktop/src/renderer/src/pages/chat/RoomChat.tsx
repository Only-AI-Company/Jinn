import { useEffect, useState, useRef, useCallback, type ReactElement } from "react";
import { UserPlus } from "lucide-react";
import type { ThreadRecord } from "@shared/domain";
import type { EventOf, RoomView, RoomRequest } from "@shared/room";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { MarkdownContent } from "@/components/ui/markdown-content";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useAppStore } from "@/store/useAppStore";
import { TaskCreateDialog } from "../resources/workbench/TaskCreateDialog";

type Ask = EventOf<"ask">;
type Answer = EventOf<"result">;
type Write = Extract<RoomRequest, { action: "goal" }>;
function toggle(list: readonly string[], id: string) {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}
function roster(v?: RoomView) {
  return v?.events.findLast((e): e is EventOf<"members"> => e.type === "members");
}
const failure = "请重新加载后再试，已保存的记录仍保留。";

export function Invite({ thread }: { thread: ThreadRecord }): ReactElement | null {
  const [open, setOpen] = useState(false),
    [view, setView] = useState<RoomView>(),
    [error, setError] = useState(""),
    [query, setQuery] = useState("");
  const [ids, setIds] = useState<string[]>([]),
    [primary, setPrimary] = useState(""),
    [busy, setBusy] = useState(false);
  if (thread.systemKind || thread.rhythmId || thread.channelBinding || thread.state === "archived") return null;
  async function show() {
    setOpen(true);
    setQuery("");
    setView(undefined);
    setError("");
    try {
      const v = await getJinnApi()!.room(thread.id, { action: "load" });
      const m = roster(v);
      setIds(m?.ids ?? [thread.partnerId]);
      setPrimary(m?.defaultId ?? thread.partnerId);
      setView(v);
    } catch (e) {
      setError(ipcErrorMessage(e));
    }
  }
  async function save() {
    setBusy(true);
    try {
      await getJinnApi()!.room(thread.id, { action: roster(view) ? "members" : "upgrade", ids, defaultId: primary });
      await useAppStore.getState().refreshSidebarCounts();
      setOpen(false);
    } catch (e) {
      setError(ipcErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const configured = !!roster(view);
  return (
    <>
      <Button variant="ghost" size="icon-xs" aria-label="邀请伙伴" title="邀请伙伴" onClick={() => void show()}>
        <UserPlus />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{configured ? "管理群聊成员" : "邀请伙伴加入临时群聊"}</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {configured
                ? "成员只有被点名时才会回答。"
                : "确认后本对话将转为群聊，不能切回单聊。成员首次回答时会收到公开历史和目标章程。附件保留在原记录中，仅导入引用。"}
            </p>
            <Input
              aria-label="搜索群聊伙伴"
              placeholder="搜索伙伴"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {!view && !error && "正在加载伙伴…"}
            {view?.options
              .filter((p) => p.name.includes(query))
              .map((p) => (
                <div className="flex items-center gap-2" key={p.id}>
                  <Button
                    className="flex-1 justify-start"
                    size="sm"
                    variant={ids.includes(p.id) ? "secondary" : "ghost"}
                    aria-pressed={ids.includes(p.id)}
                    disabled={(!configured && p.id === thread.partnerId) || (!!p.disabled && !ids.includes(p.id))}
                    onClick={() => {
                      const next = toggle(ids, p.id);
                      setIds(next);
                      if (!next.includes(primary)) setPrimary(next[0] ?? "");
                    }}
                  >
                    {p.name}
                    {p.disabled ? " · " + p.disabled : p.external ? " · 外部代理" : ""}
                  </Button>
                  {ids.includes(p.id) && (
                    <Button size="xs" variant="ghost" onClick={() => setPrimary(p.id)}>
                      {primary === p.id ? "默认应答" : "设为默认"}
                    </Button>
                  )}
                </div>
              ))}
            {!view?.options.some((p) => p.name.includes(query)) && view && <p>没有匹配的伙伴，请调整搜索词。</p>}
            {view?.options.some((p) => p.external && ids.includes(p.id)) && (
              <p className="text-xs text-warning">
                外部代理只读访问工作目录，可能联网并保存自身状态。请勿分享私密资料。
              </p>
            )}
            {error && (
              <p role="alert">
                {error} {failure}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button disabled={busy || !view || ids.length < (configured ? 1 : 2)} onClick={() => void save()}>
              {configured ? "保存成员" : "确认转为群聊"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function RoomChat({ thread }: { thread: ThreadRecord }): ReactElement {
  const id = thread.id;
  const [v, setView] = useState<RoomView>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const partners = useAppStore(s => s.partners);
  const { anonymous = false, picked = [], tabs = {} } = useAppStore(s => s.roomPreferences[id]) ?? {};
  const setPreferences = useAppStore(s => s.setRoomPreferences);
  const [quote, setQuote] = useState<Answer>();
  const [task, setTask] = useState<Answer>(),
    [write, setWrite] = useState<Write>(),
    [created, setCreated] = useState("");
  const [preview, setPreview] = useState(""),
    [wide, setWide] = useState(false),
    [now, setNow] = useState(Date.now);
  const draft = useAppStore((s) => s.draftsByThread[id] ?? ""),
    goals = useAppStore((s) => s.goals);
  const setDraft = (value: string) => useAppStore.getState().setDraft(id, value);
  const timeline = useRef<HTMLDivElement>(null);
  const refresh = useCallback(async () => {
    try {
      const next = await getJinnApi()!.room(id, { action: "load" });
      setView((prev) => (prev && prev.events.length > next.events.length ? prev : next));
    } catch (e) {
      setError(ipcErrorMessage(e));
    }
  }, [id]);
  useEffect(() => {
    const unsubscribe = getJinnApi()!.onRoomChanged((e) => {
      if (e.id === id) void refresh();
    });
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [refresh, id]);
  useEffect(() => {
    const el = timeline.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWide(el.clientWidth >= 960));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const group = roster(v);
  const events = v?.events ?? [];
  const questions = events.filter((e): e is Ask => e.type === "ask");
  const pending = questions.filter((q) => !events.some((e) => e.type === "publish" && e.batch === q.batch));
  useEffect(() => {
    if (pending.length) {
      const t = setInterval(() => setNow(Date.now()), 1000);
      const poll = setInterval(refresh, 5000);
      return () => {
        clearInterval(t);
        clearInterval(poll);
      };
    }
  }, [pending.length, refresh]);
  useEffect(() => {
    const el = timeline.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [questions.length, !!v]);
  const name = (p: string) => group?.names[group.ids.indexOf(p)] ?? p;
  const active = (p: string) =>
    pending.some(
      (q) =>
        q.targets.includes(p) && !events.some((e) => e.type === "result" && e.batch === q.batch && e.partner === p),
    );
  const mentioned =
    group?.ids.filter((p) =>
      draft
        .split("@" + name(p))
        .slice(1)
        .some((t) => !t || /^[\s，。？！、,:：]/u.test(t)),
    ) ?? [];
  const targets = group?.ids.filter((p) => picked.includes(p) || mentioned.includes(p)) ?? [];
  async function act(input: RoomRequest) {
    setBusy(true);
    setError("");
    try {
      const next = await getJinnApi()!.room(id, input);
      if (input.action === "send") {
        if (useAppStore.getState().draftsByThread[id] === draft) setDraft("");
        setQuote(undefined);
      }
      if (input.action === "goal") setWrite(undefined);
      if (next.preview) setPreview(next.preview);
      await refresh();
    } catch (e) {
      setError(ipcErrorMessage(e));
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const send = () => {
    if (mentioned.some((p) => group?.names.filter((n) => n === name(p)).length !== 1)) {
      setError("重名伙伴无法通过 @ 区分，请移除提及并点击成员。");
      return;
    }
    if (!busy && draft.trim()) void act({ action: "send", targets, text: draft, anonymous, quote: quote?.id });
  };
  return (
    <>
      <div ref={timeline} className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-14">
        <div className="mx-auto max-w-6xl space-y-5 text-sm">
          {!v && !error && "正在加载群聊…"}
          {group && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <div className="hidden shrink-0 -space-x-1 sm:flex" role="group" aria-label="群聊成员">
                {group.ids.slice(0, 4).map((member, index) => (
                  <span key={member} role="img" aria-label={group.names[index]} title={group.names[index]}>
                    <OwlAvatar size="xs" avatar={partners.find(p => p.id === member)?.avatar} className="ring-1 ring-background" />
                  </span>
                ))}
              </div>
              <span className="truncate">临时群聊 · {group.names.join("、")} {v?.goal && " · " + v.goal.title}</span>
            </div>
          )}
          {events
            .filter((e) => e.type === "import")
            .map((e) => (
              <div key={e.id}>
                <strong>{e.name}</strong>
                <MarkdownContent content={e.text} />
                {e.refs.map((ref) => (
                  <Button
                    key={ref}
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void getJinnApi()!
                        .chat.openResource(ref)
                        .catch((e) => setError(ipcErrorMessage(e)))
                    }
                  >
                    查看原附件
                  </Button>
                ))}
              </div>
            ))}
          {!questions.length && group && (
            <p className="text-muted-foreground">选择伙伴一起讨论，未点名时由 {name(group.defaultId)} 回答。</p>
          )}
          {questions.map((q) => {
            const m = roster({ ...v!, events: events.slice(0, q.seq) })!;
            const done = events.some((e) => e.type === "publish" && e.batch === q.batch);
            const answers = events.filter((e): e is Answer => e.type === "result" && e.batch === q.batch);
            const label = (p: string) => m.names[m.ids.indexOf(p)] ?? "伙伴";
            const pass = answers.filter((a) => a.status === "ok" && /^PASS(?:\r?\n|$)/.test(a.text));
            const queued = q.targets.filter(
              (p) =>
                !answers.some((a) => a.partner === p) &&
                !events.some((e) => e.type === "start" && e.batch === q.batch && e.partner === p),
            );
            const visible = q.targets.filter((p) => !pass.some((a) => a.partner === p));
            const selected = tabs[q.batch];
            const card = (p: string) => {
              const a = answers.find((r) => r.partner === p);
              const running = events.some((e) => e.type === "start" && e.batch === q.batch && e.partner === p);
              return (
                <div key={p} className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4">
                  <strong>{label(p)}</strong>
                  {!a ? (
                    <div role="status">
                      {running ? "正在回答" : "排队中"} · {Math.max(0, Math.floor((now - q.at) / 1000))} 秒{" "}
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void act({ action: "stop", batch: q.batch, partner: p })}
                      >
                        {running ? "停止" : "取消"}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className={wide && visible.length === 2 ? "max-h-[56vh] overflow-auto" : undefined}>
                        <MarkdownContent content={a.text} />
                      </div>
                      {a.status !== "ok" ? (
                        <div className="text-warning">
                          {a.status === "cancelled" ? "已停止" : "未完成"}
                          {done &&
                            !questions.some(
                              (n) => n.seq > q.seq && n.original === (q.original ?? q.batch) && n.targets.includes(p),
                            ) && (
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => void act({ action: "retry", batch: q.batch, partner: p })}
                              >
                                重试
                              </Button>
                            )}
                        </div>
                      ) : !done ? (
                        <span className="text-xs text-muted-foreground">等待本轮公开</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          <Button variant="ghost" size="xs" onClick={() => setQuote(a)}>
                            引用回复
                          </Button>
                          {v?.goal && (
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() =>
                                setWrite({
                                  action: "goal",
                                  field: "objective",
                                  digest: v.goal!.digest,
                                  result: a.id,
                                  append: true,
                                  text: a.text,
                                })
                              }
                            >
                              写入目标
                            </Button>
                          )}
                          <Button variant="ghost" size="xs" onClick={() => setTask(a)}>
                            转为任务
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            };
            return (
              <section key={q.id} className="space-y-2">
                <div className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-xl bg-surface-recessed px-4 py-2">
                  {q.original ? "重试 · " : ""}
                  {q.text}
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  {q.anonymous ? "匿名评议" : "讨论"} · {q.targets.map(label).join("、")}
                  <Button variant="ghost" size="xs" onClick={() => void act({ action: "preview", batch: q.batch })}>
                    查看上下文
                  </Button>
                  {!!queued.length && <span role="status">{queued.length} 位排队中</span>}
                  {!done && (
                    <Button variant="ghost" size="xs" onClick={() => void act({ action: "stop", batch: q.batch })}>
                      停止本轮
                    </Button>
                  )}
                </div>
                {visible.length <= 1 ? (
                  visible.map(card)
                ) : (
                  <Tabs
                    value={selected && (selected === "auto" || visible.includes(selected))
                      ? selected : wide && visible.length === 2 ? "auto" : visible[0]}
                    onValueChange={value => setPreferences(id, { tabs: { ...tabs, [q.batch]: value } })}
                  >
                    <TabsList className="max-w-full justify-start overflow-x-auto">
                      <TabsTrigger value="auto">{wide && visible.length === 2 ? "并排" : "全部"}</TabsTrigger>
                      {visible.map((p) => (
                        <TabsTrigger key={p} value={p}>
                          {label(p)}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                    <TabsContent
                      value="auto"
                      className={wide && visible.length === 2 ? "grid grid-cols-2 gap-3" : "space-y-2"}
                    >
                      {visible.map(card)}
                    </TabsContent>
                    {visible.map((p) => (
                      <TabsContent key={p} value={p}>
                        {card(p)}
                      </TabsContent>
                    ))}
                  </Tabs>
                )}
                {!!pass.length && (
                  <details>
                    <summary>{pass.length} 位伙伴无新增意见</summary>
                    {pass.map((a) => (
                      <p key={a.id}>
                        {label(a.partner)} · {a.text}
                      </p>
                    ))}
                  </details>
                )}
              </section>
            );
          })}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl space-y-2 px-5 pb-4 text-xs">
        {error && (
          <div role="alert" className="text-destructive">
            {error} {failure}
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setError("");
                void refresh();
              }}
            >
              重新加载
            </Button>
          </div>
        )}
        {created && (
          <Button size="xs" onClick={() => void useAppStore.getState().focusResource("task:" + created)}>
            查看已创建任务
          </Button>
        )}
        {!!pending.length && <p className="text-muted-foreground">未公开的回答不会带入下一轮。</p>}
        {quote && (
          <Button variant="secondary" size="xs" onClick={() => setQuote(undefined)}>
            取消引用 · {quote.text.slice(0, 32)}
          </Button>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {group?.ids.map((p) => (
            <Button
              key={p}
              size="xs"
              aria-label={"点名" + name(p)}
              aria-pressed={targets.includes(p)}
              variant={targets.includes(p) ? "default" : "secondary"}
              title={active(p) ? "正在回答，请等待或停止" : name(p)}
              disabled={active(p)}
              onClick={() => {
                if (mentioned.includes(p)) setDraft(draft.replaceAll("@" + name(p), ""));
                setPreferences(id, { picked: targets.includes(p) ? picked.filter((x) => x !== p) : toggle(picked, p) });
              }}
            >
              {name(p)}
              {!targets.length && group.defaultId === p ? " · 默认" : ""}
            </Button>
          ))}
          <Switch aria-label="匿名评议" checked={anonymous} onCheckedChange={value => setPreferences(id, { anonymous: value })} />
          匿名评议
        </div>
        {anonymous && <p>仅隐藏来源标签，正文和风格可能暴露身份。</p>}
        <div className="flex items-end gap-2">
          <Textarea
            value={draft}
            aria-label="群聊消息"
            placeholder="输入问题，@伙伴 或点击上方点名 · 群聊暂不支持附件"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          <Button disabled={busy || !group || !draft.trim()} onClick={send}>
            发送到群聊
          </Button>
        </div>
      </div>
      <Dialog open={!!preview} onOpenChange={() => setPreview("")}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>本轮可见上下文</DialogTitle>
          </DialogHeader>
          <DialogBody className="whitespace-pre-wrap break-words">{preview}</DialogBody>
        </DialogContent>
      </Dialog>
      {write && v?.goal && (
        <Dialog open onOpenChange={() => setWrite(undefined)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>写入目标 · {v.goal.title}</DialogTitle>
            </DialogHeader>
            <DialogBody className="space-y-3">
              {(["objective", "successCriteria", "boundaries"] as const).map((field, i) => (
                <Button
                  key={field}
                  size="sm"
                  variant={write.field === field ? "secondary" : "ghost"}
                  onClick={() => setWrite({ ...write, field })}
                >
                  {["目标说明", "成功标准", "边界"][i]}
                </Button>
              ))}
              <p className="whitespace-pre-wrap">{v.goal[write.field] || "暂无原文"}</p>
              <Textarea
                aria-label="目标结论"
                value={write.text}
                onChange={(e) => setWrite({ ...write, text: e.target.value })}
              />
              <Switch checked={write.append} onCheckedChange={(append) => setWrite({ ...write, append })} />{" "}
              {write.append ? "追加到末尾" : "替换原文"}
              {error && <p role="alert">{error}</p>}
            </DialogBody>
            <DialogFooter>
              {write.digest !== v.goal.digest ? (
                <Button onClick={() => setWrite({ ...write, digest: v.goal!.digest })}>已核对最新章程</Button>
              ) : (
                <Button disabled={busy || !write.text.trim()} onClick={() => void act(write)}>
                  确认写入
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {task && (
        <TaskCreateDialog
          open
          goals={goals}
          defaultGoalId={thread.goalId}
          source={{
            title: task.text.slice(0, 60),
            description: task.text + "\n\n来源 {{thread:" + id + "}} · " + task.id,
            cwd: thread.workspacePath,
          }}
          onClose={() => setTask(undefined)}
          onCreated={(id) => {
            setCreated(id);
            setTask(undefined);
          }}
        />
      )}
    </>
  );
}
