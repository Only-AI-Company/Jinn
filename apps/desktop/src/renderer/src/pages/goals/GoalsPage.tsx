import { Clock, Plus, Target } from "lucide-react";
import { newId } from "@shared/ids";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type {
  ArtifactRecord,
  GoalProgressReadingInput,
  GoalRecord,
  GoalTaskCountSnapshot,
  RhythmRecord,
} from "@shared/domain";
import type { TaskListItem } from "@shared/taskIpc";
import { formatResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { SubTaskDrawer } from "@/components/domains/SubTaskDrawer";
import { Button } from "@/components/ui/button";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { useAppStore } from "@/store/useAppStore";
import { GoalCard } from "./GoalCard";
import { GoalDialog } from "./GoalDialog";
import { GoalProgressDialog } from "./GoalProgressDialog";
import { resolveGoalEntryThread } from "./goalThread";
import { RhythmCard } from "./RhythmCard";
import { RhythmDialog } from "./RhythmDialog";
import { SystemTasksSection } from "./SystemTasksSection";
import { deleteSystemTask, openSystemTaskSource, repairSystemTask } from "./systemTaskActions";
import {
  buildGoalProgressInputFromDraft,
  goalDraftFrom,
  newGoalDraft,
  newRhythmDraft,
  rhythmDraftFrom,
  type GoalDraft,
  type RhythmDraft,
} from "./goalDrafts";

export function GoalsPage(): ReactElement {
  const createNewThread = useAppStore((s) => s.createNewThread);
  const focusResource = useAppStore((s) => s.focusResource);
  const resolveResources = useAppStore((s) => s.resolveResources);
  const setActiveThread = useAppStore((s) => s.setActiveThread);
  const threads = useAppStore((s) => s.threads);

  const [goals, setGoals] = useState<readonly GoalRecord[]>([]);
  const [rhythms, setRhythms] = useState<readonly RhythmRecord[]>([]);
  const [tasksByGoal, setTasksByGoal] = useState<Readonly<Record<string, readonly TaskListItem[]>>>({});
  const [artifactsByGoal, setArtifactsByGoal] = useState<Readonly<Record<string, readonly ArtifactRecord[]>>>({});
  const [taskCountsByGoal, setTaskCountsByGoal] = useState<Readonly<Record<string, GoalTaskCountSnapshot & { readonly open: number }>>>({});
  const [artifactsTotalByGoal, setArtifactsTotalByGoal] = useState<Readonly<Record<string, number>>>({});
  const [runningRhythmIds, setRunningRhythmIds] = useState<readonly string[]>([]);
  const [rhythmsEnabled, setRhythmsEnabled] = useState(true);
  // S1: the effective default lives in config (post-migration); the input re-syncs on load (line below).
  const [maxConcurrent, setMaxConcurrent] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A failed task/artifact read is a local miss: the goal itself and the schedules are still real.
  const [linkedError, setLinkedError] = useState<string | null>(null);
  const [goalDraft, setGoalDraft] = useState<GoalDraft | null>(null);
  const [progressGoal, setProgressGoal] = useState<GoalRecord | null>(null);
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);
  const [rhythmDraft, setRhythmDraft] = useState<RhythmDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [viewFilter, setViewFilter] = useState<"all" | "goals" | "rhythms" | "system">("all");

  // System tasks are the host's own action rhythms; they are shown apart and never edited here.
  const conversationalRhythms = rhythms.filter((rhythm) => !rhythm.action && !rhythm.actionInvalid);
  const systemRhythms = rhythms.filter((rhythm) => rhythm.action || rhythm.actionInvalid);

  // A read that was overtaken by a newer change is dropped on arrival: otherwise a change landing
  // while the lists are being read would leave the page one write behind.
  const reading = useRef(0);
  // `quiet` reads the lists again without the loading state: what is on screen stays until the new
  // list is there — a change made in a conversation must not blank the page.
  const load = async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setLoading(false);
      return;
    }
    if (!quiet) setLoading(true);
    const mine = ++reading.current;
    try {
      const [g, r, running, cfg] = await Promise.all([
        api.goals.listGoals(),
        api.goals.listRhythms(),
        api.goals.listRunningRhythms?.() ?? Promise.resolve([]),
        api.settings.getConfig().catch(() => null),
      ]);
      if (mine !== reading.current) return;
      setGoals(g);
      setRhythms(r);
      setRunningRhythmIds(running);
      if (cfg) setRhythmsEnabled(cfg.rhythmsEnabled);
      if (cfg?.maxConcurrentRhythms) setMaxConcurrent(Math.max(1, Math.min(8, cfg.maxConcurrentRhythms)));
      setError(null);
      // The goal body, rhythm indicators and switches are ready now; linked reads must not hold them.
      if (mine === reading.current) setLoading(false);
      // The linked reads are settled on their own: one slow or failing goal must not keep the
      // rhythm indicators, the global switch and the concurrency cap from showing.
      const linked = await Promise.all(g.map(async (goal) => {
        const [openTasks, doneTasks, artifacts] = await Promise.allSettled([
          api.goals.pageTasks({ goalId: goal.id, openOnly: true, limit: 8 }),
          api.goals.pageTasks({ goalId: goal.id, status: "done", limit: 1 }),
          api.resources.pageArtifacts({ goalId: goal.id, limit: 6 }),
        ]);
        return { goalId: goal.id, openTasks, doneTasks, artifacts };
      }));
      if (mine !== reading.current) return;
      const goalIds = new Set(g.map((goal) => goal.id));
      const taskReads: Array<readonly [string, readonly TaskListItem[], number, number]> = [];
      const artifactReads: Array<readonly [string, readonly ArtifactRecord[], number]> = [];
      let failures = 0;
      for (const entry of linked) {
        if (entry.openTasks.status === "fulfilled") {
          const openTotal = entry.openTasks.value.total;
          const doneTotal = entry.doneTasks.status === "fulfilled" ? entry.doneTasks.value.total : 0;
          if (entry.doneTasks.status !== "fulfilled") failures += 1;
          taskReads.push([entry.goalId, entry.openTasks.value.items, openTotal, doneTotal]);
        } else {
          failures += 1;
        }
        if (entry.artifacts.status === "fulfilled") artifactReads.push([entry.goalId, entry.artifacts.value.items, entry.artifacts.value.total]);
        else failures += 1;
      }
      setTasksByGoal((previous) => {
        const next: Record<string, readonly TaskListItem[]> = Object.fromEntries(
          Object.entries(previous).filter(([goalId]) => goalIds.has(goalId)),
        );
        for (const [goalId, tasks] of taskReads) next[goalId] = tasks;
        return next;
      });
      setArtifactsByGoal((previous) => {
        const next: Record<string, readonly ArtifactRecord[]> = Object.fromEntries(
          Object.entries(previous).filter(([goalId]) => goalIds.has(goalId)),
        );
        for (const [goalId, artifacts] of artifactReads) next[goalId] = artifacts;
        return next;
      });
      setTaskCountsByGoal((previous) => {
        const next: Record<string, GoalTaskCountSnapshot & { readonly open: number }> = Object.fromEntries(
          Object.entries(previous).filter(([goalId]) => goalIds.has(goalId)),
        );
        for (const [goalId, , openTotal, doneTotal] of taskReads) {
          next[goalId] = { open: openTotal, done: doneTotal, total: openTotal + doneTotal };
        }
        return next;
      });
      setArtifactsTotalByGoal((previous) => {
        const next: Record<string, number> = Object.fromEntries(
          Object.entries(previous).filter(([goalId]) => goalIds.has(goalId)),
        );
        for (const [goalId, , total] of artifactReads) next[goalId] = total;
        return next;
      });
      // One batch resolve for every linked card, instead of one round trip per chip.
      const refs = [
        ...taskReads.flatMap(([, tasks]) => tasks.map((task) => formatResourceRef({ kind: "task", target: task.id }))),
        ...artifactReads.flatMap(([, artifacts]) => artifacts.map((artifact) => formatResourceRef({ kind: "artifact", target: artifact.id }))),
      ];
      if (refs.length > 0) void resolveResources(refs);
      setLinkedError(
        failures > 0
          ? `有 ${failures} 项任务或产物没有读到，目标卡片里显示的是上一次读到的内容。`
          : null,
      );
    } catch (err) {
      if (mine === reading.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      // A dropped read leaves the loading state to the read that overtook it.
      if (mine === reading.current) setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);
  // A goal or rhythm made, changed or removed anywhere — by the model in a conversation included.
  useDomainRevision(["goals", "rhythms"], () => load(true));

  const handleCreateGoalViaChat = async (): Promise<void> => {
    await createNewThread({
      title: "共建新目标",
      seedDraft:
        "我想建立一条长期推进的目标。请先和我对齐：1) 想达成什么；2) 怎么衡量达成；3) 边界与约束；4) 是否绑定定时任务。",
    });
  };

  const handleOpenGoalThread = async (goal: GoalRecord): Promise<void> => {
    // Pure navigation: entry resolves the advancing conversation from the goal-bound threads
    // (rhythm lanes included) and never re-points the goal at another conversation.
    const target = resolveGoalEntryThread(goal, threads);
    if (target) {
      setActiveThread(target.id);
      return;
    }
    // Nothing is bound anywhere: settle the goal's conversation at birth, once.
    const created = await createNewThread({
      partnerId: "boss",
      goalId: goal.id,
      workspacePath: goal.workspacePath,
      title: goal.title.slice(0, 28),
    });
    if (created) {
      await getJinnApi()?.goals.upsertGoal({ id: goal.id, threadId: created.id });
      await load(true);
    } else {
      toast.error("打开对话失败，请稍后重试；目标本身不受影响。");
    }
  };

  const handleSaveGoal = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !goalDraft || !goalDraft.title.trim() || saving) return;
    setSaving(true);
    try {
      const progress = buildGoalProgressInputFromDraft(goalDraft);
      const id = goalDraft.id ?? newId("goal");
      await api.goals.upsertGoal({
        id,
        expectedUpdatedAt: goalDraft.expectedUpdatedAt,
        title: goalDraft.title.trim(),
        objective: goalDraft.objective.trim(),
        successCriteria: goalDraft.successCriteria.trim(),
        boundaries: goalDraft.boundaries.trim(),
        stage: goalDraft.stage,
        status: goalDraft.status,
        workspacePath: goalDraft.workspacePath,
        threadId: goalDraft.threadId,
        assets: goalDraft.assets,
        progress,
      });
      setGoalDraft(null);
      toast.success(goalDraft.id ? "目标已更新" : "长期目标已创建");
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存目标失败");
    } finally {
      setSaving(false);
    }
  };

  const handleRecordGoalProgress = async (goalId: string, input: GoalProgressReadingInput): Promise<void> => {
    const api = getJinnApi();
    if (!api || saving) return;
    setSaving(true);
    try {
      await api.goals.recordGoalProgress(goalId, input);
      setProgressGoal(null);
      toast.success("目标进度已更新");
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "记录进度失败，原进度未改动");
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmGoalAchieved = async (goal: GoalRecord): Promise<void> => {
    const api = getJinnApi();
    if (!api || saving) return;
    setSaving(true);
    try {
      await api.goals.upsertGoal({ id: goal.id, status: "achieved" });
      toast.success(`已确认目标「${goal.title}」达成`);
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新目标状态失败");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRhythm = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !rhythmDraft || !rhythmDraft.title.trim() || saving) return;
    const targetRef = rhythmDraft.targetRef.trim() || null;
    if (!targetRef && !rhythmDraft.prompt.trim()) return;
    const id = rhythmDraft.id ?? newId("rhy");
    setSaving(true);
    try {
      const parsedTimeout = rhythmDraft.timeoutMinutes.trim() ? Number(rhythmDraft.timeoutMinutes.trim()) : null;
      await api.goals.upsertRhythm({
        id,
        goalId: rhythmDraft.goalId === "__none__" ? null : rhythmDraft.goalId,
        partnerId: rhythmDraft.partnerId ?? "boss",
        title: rhythmDraft.title.trim(),
        targetRef,
        runOnce: rhythmDraft.runOnce,
        runAt: rhythmDraft.runOnce ? rhythmDraft.runAt : null,
        cronExpr: rhythmDraft.runOnce ? "" : rhythmDraft.cronExpr.trim(),
        timezone: rhythmDraft.timezone.trim() || null,
        timeoutMinutes: parsedTimeout && Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.floor(parsedTimeout) : null,
        sessionMode: rhythmDraft.sessionMode,
        // A goal's schedule may say what to do for the goal; a task's work is the task's own.
        prompt: !targetRef || targetRef.startsWith("goal:") ? rhythmDraft.prompt.trim() : "",
        enabled: rhythmDraft.enabled,
      });
      setRhythmDraft(null);
      toast.success(rhythmDraft.id ? "定时触发器已更新" : "定时触发器已创建");
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存定时触发器失败");
    } finally {
      setSaving(false);
    }
  };

  const handleConvertRhythmToTask = async (rhythm: RhythmRecord): Promise<void> => {
    const api = getJinnApi();
    if (!api || saving) return;
    setSaving(true);
    try {
      const created = await api.goals.upsertTask({
        title: rhythm.title,
        description: rhythm.prompt,
        goalId: rhythm.goalId,
        priority: 2,
      });
      await api.goals.upsertRhythm({
        id: rhythm.id,
        targetRef: `task:${created.id}`,
        prompt: "",
      });
      toast.success(`已转为任务「${created.title}」并绑定原定时触发器`);
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "转换失败，原定时任务保持不变");
    } finally {
      setSaving(false);
    }
  };

  const startNewGoal = (): void => {
    setRhythmDraft(null);
    setGoalDraft(newGoalDraft());
  };

  const startNewRhythm = (): void => {
    setGoalDraft(null);
    setRhythmDraft(newRhythmDraft());
  };

  const startEditGoal = (goal: GoalRecord): void => {
    setRhythmDraft(null);
    setGoalDraft(goalDraftFrom(goal));
  };

  const startEditRhythm = (rhythm: RhythmRecord): void => {
    setGoalDraft(null);
    setRhythmDraft(rhythmDraftFrom(rhythm));
  };

  const handleDeleteGoal = (goal: GoalRecord): void => {
    void getJinnApi()
      ?.goals.deleteGoal(goal.id)
      .then(async () => {
        toast.success(`已删除目标「${goal.title}」`);
        await load(true);
        })
      .catch((err: unknown) =>
        toast.error(err instanceof Error ? err.message : "删除失败，目标保持不变，请重试。"),
      );
  };

  const handleRestoreRhythm = async (rhythm: RhythmRecord): Promise<void> => {
    try {
      await getJinnApi()?.goals.toggleRhythm(rhythm.id, true);
      toast.success(`已恢复「${rhythm.title}」，将按计划继续自动巡检。`);
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "恢复失败，定时任务保持暂停。");
    }
  };

  const handleTriggerRhythm = async (rhythm: RhythmRecord): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      toast.error(`定时任务「${rhythm.title}」没有启动：界面没有连上应用。重新打开这个页面再试；定时任务本身没有改动。`);
      return;
    }
    try {
      await api.goals.startRhythmNow(rhythm.id);
      await load(true);
      toast.success(`已启动「${rhythm.title}」，执行过程会显示在定时任务卡片中。`);
    } catch (error) {
      toast.error(`定时任务「${rhythm.title}」没有启动：${ipcErrorMessage(error)}。定时任务配置和已有会话未受影响。`);
    }
  };

  const handleCancelRhythm = async (rhythm: RhythmRecord): Promise<void> => {
    try {
      await getJinnApi()?.goals.cancelRhythm(rhythm.id);
      toast.success(`已停止定时任务「${rhythm.title}」`);
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "停止失败");
    }
  };

  const handleToggleGlobalRhythms = async (checked: boolean): Promise<void> => {
    try {
      const updated = await getJinnApi()?.settings.updateConfig({ rhythmsEnabled: checked });
      if (updated) setRhythmsEnabled(updated.rhythmsEnabled);
      toast.success(checked ? "已恢复全部定时任务自动调度" : "已全局暂停全部定时任务自动触发");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新定时任务总开关失败");
    }
  };

  // How many rhythms may run at one time. One at a time keeps a later run from repeating what an
  // earlier one sent; more is for schedules that cannot wait for each other.
  const handleMaxConcurrent = async (value: number): Promise<void> => {
    try {
      const updated = await getJinnApi()?.settings.updateConfig({ maxConcurrentRhythms: value });
      setMaxConcurrent(updated?.maxConcurrentRhythms ?? value);
      toast.success(`现在最多同时运行 ${value} 条定时任务`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "没能改同时运行的上限");
    }
  };

  const handleToggleRhythm = async (rhythm: RhythmRecord, checked: boolean): Promise<void> => {
    try {
      await getJinnApi()?.goals.toggleRhythm(rhythm.id, checked);
      await load(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启停失败，定时任务状态未改变。");
    }
  };

  const handleDeleteRhythm = (rhythm: RhythmRecord): void => {
    void getJinnApi()
      ?.goals.deleteRhythm(rhythm.id)
      .then(async () => {
        toast.success(`已删除定时任务「${rhythm.title}」`);
        await load(true);
      })
      .catch((err: unknown) =>
        toast.error(err instanceof Error ? err.message : "删除失败，定时任务保持不变，请重试。"),
      );
  };

  const showGoals = viewFilter === "all" || viewFilter === "goals";
  const showRhythms = viewFilter === "all" || viewFilter === "rhythms";
  const showSystem = viewFilter === "all" || viewFilter === "system";

  return (
    <PageShell>
      <PageHeader
        title="目标与定时任务"
        description="管理长期推进的目标、衡量标准、工作目录授权与定时巡检任务。"
        actions={
          <>
            <Button size="sm" variant="surface" shape="pill" onClick={startNewRhythm}>
              <Clock className="size-3.5 text-muted-foreground" />
              新建定时任务
            </Button>
            <Button size="sm" variant="surface" shape="pill" onClick={startNewGoal}>
              <Plus className="size-3.5 text-muted-foreground" />
              新建目标
            </Button>
            <Button size="sm" variant="default" shape="pill" onClick={() => void handleCreateGoalViaChat()}>
              <Target className="size-3.5" />
              在对话中共建
            </Button>
          </>
        }
      />

        {/* Lightweight view filter bar: defaults to all so every section remains reachable without hiding */}
        <Tabs value={viewFilter} onValueChange={(value) => setViewFilter(value as "all" | "goals" | "rhythms" | "system")}>
          <TabsList aria-label="视图筛选">
            <TabsTrigger value="all">全部</TabsTrigger>
            <TabsTrigger value="goals">长期目标 ({goals.length})</TabsTrigger>
            <TabsTrigger value="rhythms">定时任务 ({conversationalRhythms.length})</TabsTrigger>
            <TabsTrigger value="system">系统任务 ({systemRhythms.length})</TabsTrigger>
          </TabsList>
        </Tabs>

        <GoalDialog
          draft={goalDraft}
          saving={saving}
          onChange={setGoalDraft}
          onClose={() => setGoalDraft(null)}
          onSave={() => void handleSaveGoal()}
        />

        <GoalProgressDialog
          goal={progressGoal}
          saving={saving}
          onClose={() => setProgressGoal(null)}
          onSubmit={handleRecordGoalProgress}
        />

        <RhythmDialog
          draft={rhythmDraft}
          goals={goals}
          saving={saving}
          onChange={setRhythmDraft}
          onClose={() => setRhythmDraft(null)}
          onSave={() => void handleSaveRhythm()}
        />

        {error && (
          <ErrorBanner
            whatHappened={`加载目标与定时任务失败：${error}`}
            whatToDo="请点击重试。"
            whatIsSafe="已保存的目标与定时任务数据未受影响。"
            onRetry={() => void load()}
          />
        )}

        {!loading && linkedError && (
          <ErrorBanner
            whatHappened={linkedError}
            whatToDo="点击重试只会重新读取任务与产物。"
            whatIsSafe="目标、衡量标准与定时任务本身不受影响。"
            onRetry={() => void load(true)}
          />
        )}

        {loading ? (
          <div className="py-12 text-center text-[13px] text-muted-foreground">加载中...</div>
        ) : (
          <div className="flex flex-col gap-7">
            {showGoals && (
              <section className="space-y-3">
                <h2 className="text-[13px] font-semibold tracking-tight text-foreground/90">长期目标 ({goals.length})</h2>
                {goals.length === 0 ? (
                  <div className="flex flex-col items-center gap-2.5 rounded-2xl bg-surface-recessed/65 py-12 text-center text-[13px] text-muted-foreground">
                    <Target className="size-6 opacity-35" />
                    <p>还没有建立长期目标。</p>
                    <div className="mt-1 flex gap-2">
                      <Button size="sm" variant="secondary" className="rounded-full" onClick={startNewGoal}>
                        直接新建目标
                      </Button>
                      <Button size="sm" variant="default" className="rounded-full" onClick={() => void handleCreateGoalViaChat()}>
                        在对话中共建
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="grid gap-3">
                    {goals.map((goal) => {
                      const counts = taskCountsByGoal[goal.id];
                      return (
                        <GoalCard
                          key={goal.id}
                          goal={goal}
                          rhythms={conversationalRhythms}
                          tasks={tasksByGoal[goal.id] ?? []}
                          artifacts={artifactsByGoal[goal.id] ?? []}
                          taskCounts={counts ? { done: counts.done, total: counts.total } : undefined}
                          openTasksTotal={counts?.open}
                          tasksTotal={counts?.total ?? 0}
                          artifactsTotal={artifactsTotalByGoal[goal.id] ?? 0}
                          onOpenThread={() => void handleOpenGoalThread(goal)}
                          onOpenTask={(taskId) => setDrawerTaskId(taskId)}
                          onOpenRecordProgress={() => setProgressGoal(goal)}
                          onQuickIncrement={
                            goal.progress?.spec.kind === "number" && (goal.progress.spec.direction ?? "increase") === "increase"
                              ? () => void handleRecordGoalProgress(goal.id, { mode: "delta", amount: 1 })
                              : undefined
                          }
                          onConfirmAchieved={() => void handleConfirmGoalAchieved(goal)}
                          onEdit={() => startEditGoal(goal)}
                          onDelete={() => handleDeleteGoal(goal)}
                        />
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            {showRhythms && (
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-[13px] font-semibold tracking-tight text-foreground/90">
                    定时任务 ({conversationalRhythms.length})
                  </h2>
                  <div className="flex flex-wrap items-center gap-3 rounded-full bg-surface-recessed px-3 py-1">
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span>{rhythmsEnabled ? "自动调度已开启" : "自动调度已全局暂停"}</span>
                      <Switch
                        checked={rhythmsEnabled}
                        aria-label="定时任务自动调度总开关"
                        onCheckedChange={(checked) => void handleToggleGlobalRhythms(checked)}
                      />
                    </label>
                    <span aria-hidden="true" className="h-3.5 w-px bg-border" />
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span>同时运行</span>
                      <Select value={String(maxConcurrent ?? 3)} onValueChange={(value) => void handleMaxConcurrent(Number(value))}>
                        <SelectTrigger
                          size="sm"
                          aria-label="同时运行的定时任务上限"
                          className="h-6 rounded-full border-0 bg-background/90 px-2.5 text-xs text-foreground shadow-none"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {[1, 2, 3, 4, 6, 8].map((value) => (
                            <SelectItem key={value} value={String(value)}>
                              最多 {value} 条
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                  </div>
                </div>
                {conversationalRhythms.length === 0 ? (
                  <p className="rounded-2xl bg-surface-recessed/65 py-8 text-center text-xs text-muted-foreground">
                    暂无定时任务。休眠期间零消耗，错过多次唤醒自动合并为 1 次。
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {conversationalRhythms.map((r) => (
                      <RhythmCard
                        key={r.id}
                        rhythm={r}
                        running={runningRhythmIds.includes(r.id)}
                        onRestore={() => void handleRestoreRhythm(r)}
                        onTriggerNow={() => void handleTriggerRhythm(r)}
                        onCancel={() => void handleCancelRhythm(r)}
                        onEdit={() => startEditRhythm(r)}
                        onToggle={(checked) => void handleToggleRhythm(r, checked)}
                        onConvertToTask={() => void handleConvertRhythmToTask(r)}
                        onDelete={() => handleDeleteRhythm(r)}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}

            {showSystem && (
              <SystemTasksSection
                rhythms={systemRhythms}
                runningIds={runningRhythmIds}
                onOpenSource={(sourceId) => void openSystemTaskSource(sourceId)}
                onToggle={(rhythm, checked) => void handleToggleRhythm(rhythm, checked)}
                onDelete={(rhythm) => deleteSystemTask(rhythm, () => load(true), handleDeleteRhythm)}
                onRepair={(rhythm) => void repairSystemTask(rhythm, () => load(true))}
              />
            )}
          </div>
        )}

        <SubTaskDrawer
          taskId={drawerTaskId}
          closeLabel="返回目标页"
          onClose={() => setDrawerTaskId(null)}
          onOpenInDrawer={(nextId) => setDrawerTaskId(nextId)}
          onExpandToMain={(targetId) => {
            setDrawerTaskId(null);
            void focusResource(formatResourceRef({ kind: "task", target: targetId }), "resources");
          }}
          onChanged={() => void load(true)}
        />
    </PageShell>
  );
}
