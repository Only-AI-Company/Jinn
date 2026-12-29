import { CheckCircle2, MessageSquare, Pencil, Plus, RefreshCw, XCircle } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ArtifactRecord, PartnerConfig, PartnerJobRecord } from "@shared/domain";
import type { HostDiscoveredLocalAgent, HostPartnerRuntimeInfo, HostToolMetadata } from "@shared/hostBridge";
import type { SkillEntryView } from "@shared/skills";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { getJinnApi } from "@/lib/bridge";
import { mainAgentName } from "@/lib/agentName";
import { formatPartnerRuntime } from "@/lib/labels";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { useAppStore } from "@/store/useAppStore";
import { PartnerCard } from "./PartnerCard";
import { PartnerEditorDialog, type PartnerEditingDraft } from "./PartnerEditorDialog";
import { PartnerJobList } from "./PartnerJobList";
import { createPartnerId } from "./partnerIdentity";

const PARTNER_HEALTH_TIMEOUT_MS = 12_000;
const PARTNER_DEEP_PROBE_TIMEOUT_MS = 35_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`检测超时（${Math.round(timeoutMs / 1000)} 秒），可单独重试`)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function PartnersPage(): ReactElement {
  const createNewThread = useAppStore((s) => s.createNewThread);
  const refreshPartners = useAppStore((s) => s.refreshPartners);
  const refreshSidebarCounts = useAppStore((s) => s.refreshSidebarCounts);
  const openJobRuntime = useAppStore((s) => s.openJobRuntime);
  const models = useAppStore((s) => s.models);

  const [partners, setPartners] = useState<readonly PartnerConfig[]>([]);
  const [runtimes, setRuntimes] = useState<readonly HostPartnerRuntimeInfo[]>([]);
  const [discoveredAgents, setDiscoveredAgents] = useState<readonly HostDiscoveredLocalAgent[]>([]);
  const [toolOptions, setToolOptions] = useState<readonly HostToolMetadata[]>([]);
  const [skillOptions, setSkillOptions] = useState<readonly SkillEntryView[]>([]);
  const [jobs, setJobs] = useState<readonly PartnerJobRecord[]>([]);
  const [artifactsByJob, setArtifactsByJob] = useState<Readonly<Record<string, readonly ArtifactRecord[]>>>({});
  const [healthMap, setHealthMap] = useState<Record<string, { readonly ok: boolean; readonly detail: string; readonly unknown?: boolean }>>({});
  const [healthErrors, setHealthErrors] = useState<Readonly<Record<string, string>>>({});
  const [healthChecking, setHealthChecking] = useState<Readonly<Record<string, boolean>>>({});
  const loadSequence = useRef(0);
  const editorRequestSequence = useRef(0);
  const actionLocks = useRef(new Set<string>());
  const healthSequences = useRef(new Map<string, number>());
  const [artifactErrors, setArtifactErrors] = useState<Readonly<Record<string, string>>>({});
  const [runtimesError, setRuntimesError] = useState<string | null>(null);
  const [partnersError, setPartnersError] = useState<string | null>(null);
  const [editing, setEditing] = useState<PartnerEditingDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingJobs, setPendingJobs] = useState<ReadonlySet<string>>(new Set());
  const [pendingPartners, setPendingPartners] = useState<ReadonlySet<string>>(new Set());
  const [showAllJobs, setShowAllJobs] = useState(false);
  const [loading, setLoading] = useState(true);
  // A failed artifact or health read is a local miss: the roster and jobs still loaded.
  const [linkedError, setLinkedError] = useState<string | null>(null);
  const agentName = mainAgentName(partners);

  const selectableModels = models.filter((m) => (m.enabled || m.hasAuth) && !m.isLoopback);

  const checkPartnerHealth = async (partner: PartnerConfig, api: NonNullable<ReturnType<typeof getJinnApi>>, loadId?: number): Promise<void> => {
    const sequence = (healthSequences.current.get(partner.id) ?? 0) + 1;
    healthSequences.current.set(partner.id, sequence);
    setHealthChecking((previous) => ({ ...previous, [partner.id]: true }));
    setHealthErrors((previous) => {
      const next = { ...previous };
      delete next[partner.id];
      return next;
    });
    try {
      const health = await withTimeout(api.partners.checkHealth(partner.id), PARTNER_HEALTH_TIMEOUT_MS);
      if (healthSequences.current.get(partner.id) !== sequence || (loadId !== undefined && loadSequence.current !== loadId)) return;
      setHealthMap((previous) => ({ ...previous, [partner.id]: health }));
    } catch (error) {
      if (healthSequences.current.get(partner.id) !== sequence || (loadId !== undefined && loadSequence.current !== loadId)) return;
      const message = error instanceof Error ? error.message : String(error);
      setHealthErrors((previous) => ({ ...previous, [partner.id]: message }));
      setHealthMap((previous) => ({
        ...previous,
        [partner.id]: { ok: false, unknown: true, detail: "健康状态暂不可用" },
      }));
    } finally {
      if (healthSequences.current.get(partner.id) === sequence) {
        setHealthChecking((previous) => ({ ...previous, [partner.id]: false }));
      }
    }
  };

  const testPartnerConnection = async (partner: PartnerConfig, api: NonNullable<ReturnType<typeof getJinnApi>>): Promise<void> => {
    const sequence = (healthSequences.current.get(partner.id) ?? 0) + 1;
    healthSequences.current.set(partner.id, sequence);
    setHealthChecking((previous) => ({ ...previous, [partner.id]: true }));
    setHealthErrors((previous) => {
      const next = { ...previous };
      delete next[partner.id];
      return next;
    });
    try {
      const probe = await withTimeout(api.partners.probeSessionConfig(partner.id, true), PARTNER_DEEP_PROBE_TIMEOUT_MS);
      if (healthSequences.current.get(partner.id) !== sequence) return;
      const agentLabel = probe.agent?.name?.trim();
      setHealthMap((previous) => ({
        ...previous,
        [partner.id]: {
          ok: true,
          detail: agentLabel ? `ACP 协议连接与会话初始化成功（${agentLabel}）` : "ACP 协议连接与会话初始化成功",
        },
      }));
    } catch (error) {
      if (healthSequences.current.get(partner.id) !== sequence) return;
      const message = error instanceof Error ? error.message : String(error);
      setHealthErrors((previous) => ({ ...previous, [partner.id]: message }));
      setHealthMap((previous) => ({
        ...previous,
        [partner.id]: { ok: false, detail: message },
      }));
    } finally {
      if (healthSequences.current.get(partner.id) === sequence) {
        setHealthChecking((previous) => ({ ...previous, [partner.id]: false }));
      }
    }
  };

  const load = async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    const loadId = ++loadSequence.current;
    if (!api) {
      setLoading(false);
      setPartnersError("桌面服务暂不可用。");
      return;
    }
    if (!quiet) setLoading(true);

    void Promise.allSettled([api.settings.listToolMetadata(), api.memory.listSkills()]).then(([toolsResult, skillsResult]) => {
      if (loadSequence.current !== loadId) return;
      if (toolsResult.status === "fulfilled") setToolOptions(toolsResult.value);
      if (skillsResult.status === "fulfilled") setSkillOptions(skillsResult.value);
    });

    // The roster is the page's only blocking dependency. Render it as soon as config is read;
    // runtime discovery, jobs, artifacts and health are independent background enrichment.
    try {
      const list = await api.partners.list();
      if (loadSequence.current !== loadId) return;
      setPartners(list);
      setPartnersError(null);
      setLoading(false);
      for (const partner of list) {
        if (!partner.enabled) {
          setHealthMap((previous) => ({ ...previous, [partner.id]: { ok: false, detail: "该伙伴已停用" } }));
          continue;
        }
        void checkPartnerHealth(partner, api, loadId);
      }
    } catch (error) {
      if (loadSequence.current !== loadId) return;
      setPartnersError(error instanceof Error ? error.message : String(error));
      setLoading(false);
      return;
    }

    const [jobsResult, runtimeResult, discoveredResult] = await Promise.allSettled([
      api.partners.listJobs(),
      typeof api.partners.listRuntimes === "function" ? api.partners.listRuntimes() : Promise.resolve([] as readonly HostPartnerRuntimeInfo[]),
      typeof api.partners.discoverAgents === "function" ? api.partners.discoverAgents() : Promise.resolve([] as readonly HostDiscoveredLocalAgent[]),
    ]);
    if (loadSequence.current !== loadId) return;
    const jobsFailure = jobsResult.status === "rejected"
      ? (jobsResult.reason instanceof Error ? jobsResult.reason.message : String(jobsResult.reason)) : null;
    const runtimeFailure = runtimeResult.status === "rejected"
      ? (runtimeResult.reason instanceof Error ? runtimeResult.reason.message : String(runtimeResult.reason)) : null;
    if (jobsResult.status === "fulfilled") setJobs(jobsResult.value);
    if (runtimeResult.status === "fulfilled") setRuntimes(runtimeResult.value);
    if (discoveredResult.status === "fulfilled") setDiscoveredAgents(discoveredResult.value);
    setRuntimesError(runtimeFailure);

    const recentJobs = jobsResult.status === "fulfilled" ? jobsResult.value : jobs;
    const artifactErrorsNext: Record<string, string> = {};
    const artifactReadJobs = recentJobs.slice(0, showAllJobs ? 100 : 8);
    const artifactReads = await Promise.all(artifactReadJobs.map(async (job) => {
      try {
        return [job.id, await api.partners.listArtifacts(job.id)] as const;
      } catch (error) {
        artifactErrorsNext[job.id] = error instanceof Error ? error.message : String(error);
        return null;
      }
    }));
    if (loadSequence.current !== loadId) return;
    setArtifactsByJob((previous) => {
      const activeIds = new Set(recentJobs.map((job) => job.id));
      const next = Object.fromEntries(Object.entries(previous).filter(([id]) => activeIds.has(id)));
      for (const entry of artifactReads) if (entry) next[entry[0]] = entry[1];
      return next;
    });
    setArtifactErrors(artifactErrorsNext);
    const artifactFailures = Object.keys(artifactErrorsNext).length;
    const lookupFailures = Number(Boolean(jobsFailure)) + Number(Boolean(runtimeFailure));
    setLinkedError(artifactFailures + lookupFailures > 0
      ? `有 ${artifactFailures + lookupFailures} 项伙伴附属信息没有读到；伙伴名单和健康状态仍可独立使用。`
      : null);
  };

  useEffect(() => {
    void load();
    return () => {
      loadSequence.current += 1;
      for (const [partnerId, sequence] of healthSequences.current) {
        healthSequences.current.set(partnerId, sequence + 1);
      }
    };
  }, [showAllJobs]);
  useDomainRevision(["partners"], () => load(true));

  const openEditor = async (partner: PartnerConfig): Promise<void> => {
    const requestSequence = ++editorRequestSequence.current;
    setEditing(null);
    try {
      const prompt = (await getJinnApi()?.partners.readPrompt(partner.id)) ?? "";
      if (editorRequestSequence.current !== requestSequence) return;
      setEditing({ config: partner, prompt, persisted: true });
    } catch (error) {
      if (editorRequestSequence.current !== requestSequence) return;
      toast.error(error instanceof Error ? `读取伙伴准则失败：${error.message}` : "读取伙伴准则失败；已有配置未受影响。");
    }
  };

  const handleNewSpecialist = (): void => {
    editorRequestSequence.current += 1;
    const partnerId = createPartnerId();
    setEditing({
      config: {
        id: partnerId,
        name: "新伙伴",
        role: "worker",
        runtime: "pi-session",
        description: "负责特定领域深度研究、文案或分析（独立上下文隔离执行）",
        model: null,
        promptFile: `partners/${partnerId}.md`,
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      },
      prompt: `# 专家伙伴准则\n\n专注完成 ${agentName} 委派的专项任务，只返回可核对的事实与结论。\n`,
      persisted: false,
    });
  };

  const handleRescanAgents = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || typeof api.partners.discoverAgents !== "function") return;
    try {
      const next = await api.partners.discoverAgents();
      setDiscoveredAgents(next);
      toast.success(`已重新扫描，检测到 ${next.filter((a) => a.installed).length} 个可用 Agent`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重新扫描本机 Agent 失败");
    }
  };

  const handleSave = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !editing) return;
    if (actionLocks.current.has("save")) return;
    actionLocks.current.add("save");
    setSaving(true);
    const requestSequence = editorRequestSequence.current;
    try {
      await api.partners.upsert(editing.config, editing.prompt);
      if (requestSequence === editorRequestSequence.current) setEditing(null);
      toast.success("伙伴配置已保存");
      try {
        await Promise.all([load(), refreshPartners()]);
      } catch (refreshError) {
        toast.error(refreshError instanceof Error ? `配置已保存，但刷新视图失败：${refreshError.message}` : "配置已保存，但刷新视图失败；可重新检测状态。");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存伙伴配置失败");
    } finally {
      actionLocks.current.delete("save");
      setSaving(false);
    }
  };

  const handleTogglePartner = async (partner: PartnerConfig, checked: boolean): Promise<void> => {
    try {
      await getJinnApi()?.partners.upsert({ ...partner, enabled: checked });
      await load(true);
      await refreshPartners();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换伙伴启停状态失败，请重试；已有配置未受影响。");
    }
  };

  const handleRemovePartner = (partner: PartnerConfig): void => {
    const key = `remove:${partner.id}`;
    if (actionLocks.current.has(key)) return;
    const api = getJinnApi();
    if (!api) {
      toast.error("桌面服务暂不可用，伙伴配置未改动。");
      return;
    }
    actionLocks.current.add(key);
    setPendingPartners((previous) => new Set(previous).add(partner.id));
    void api.partners.remove(partner.id)
      .then(async (removed) => {
        if (!removed) {
          toast.error(`移除伙伴 ${partner.name} 未完成；配置可能仍在使用中，请重新检测状态。`);
          return;
        }
        toast.success(`已移除伙伴 ${partner.name}`);
        try {
          await Promise.all([load(true), refreshPartners()]);
        } catch (refreshError) {
          toast.error(refreshError instanceof Error ? `伙伴已移除，但刷新视图失败：${refreshError.message}` : "伙伴已移除，但刷新视图失败；可重新检测状态。");
        }
      })
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : `移除伙伴 ${partner.name} 失败，请重试；已有配置未受影响。`);
      })
      .finally(() => {
        actionLocks.current.delete(key);
        setPendingPartners((previous) => {
          const next = new Set(previous);
          next.delete(partner.id);
          return next;
        });
      });
  };

  const handleCancelJob = async (job: PartnerJobRecord): Promise<void> => {
    const key = `job:${job.id}`;
    if (actionLocks.current.has(key)) return;
    actionLocks.current.add(key);
    setPendingJobs((previous) => new Set(previous).add(job.id));
    try {
      const api = getJinnApi();
      if (!api) throw new Error("桌面服务暂不可用；任务状态未改动。");
      const accepted = await api.partners.cancelJob(job.id);
      if (!accepted) {
        toast.error(job.status === "queued" ? "排队任务未接受取消请求；状态可能已变化，请重新检测。" : "任务未接受取消请求；状态可能已变化，请重新检测。");
        return;
      }
      toast.success(job.status === "queued" ? "已请求取消排队任务" : "已请求取消委派任务");
      try {
        await Promise.all([load(true), refreshSidebarCounts()]);
      } catch (refreshError) {
        toast.error(refreshError instanceof Error ? `取消请求已受理，但刷新状态失败：${refreshError.message}` : "取消请求已受理，但刷新状态失败；可重新检测状态。");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消任务失败，请重试；已有结果不受影响。");
    } finally {
      actionLocks.current.delete(key);
      setPendingJobs((previous) => {
        const next = new Set(previous);
        next.delete(job.id);
        return next;
      });
    }
  };

  const boss = partners.find((p) => p.role === "boss") ?? null;
  const workers = [...partners.filter((p) => p.role !== "boss")].sort((a, b) => Number(b.enabled) - Number(a.enabled));

  return (
    <PageShell>
      <PageHeader
        title="伙伴"
        description={`${agentName} 负责全局协调与验收；专项与本地研发任务由执行伙伴隔离完成。`}
        actions={
          <>
            <Button size="sm" variant="surface" shape="pill" onClick={() => void load()}>
              <RefreshCw className="size-3.5 text-muted-foreground" />
              重新检测状态
            </Button>
            <Button size="sm" variant="default" shape="pill" onClick={handleNewSpecialist}>
              <Plus className="size-3.5" />
              新建专家伙伴
            </Button>
          </>
        }
      />

        {!loading && partnersError && (
          <ErrorBanner
            whatHappened={
              partners.length > 0
                ? `刚才没能重新读取伙伴名单，下面显示的是上一次读到的配置：${partnersError}`
                : `读取伙伴名单失败：${partnersError}`
            }
            whatToDo="点击「重新检测状态」重新读取；读取失败不会被当成没有伙伴。"
            whatIsSafe="伙伴配置、人设与委派记录都保存在本地，没有改动。"
            onRetry={() => void load(true)}
          />
        )}

        {!loading && linkedError && (
          <ErrorBanner
            whatHappened={linkedError}
            whatToDo="点击「重新检测状态」只重读驱动、产物与健康状态。"
            whatIsSafe="伙伴配置、人设与委派记录本身不受影响。"
            onRetry={() => void load(true)}
          />
        )}

        <PartnerEditorDialog
          editing={editing}
          runtimes={runtimes}
          discoveredAgents={discoveredAgents}
          onRescanAgents={() => void handleRescanAgents()}
          runtimesError={runtimesError}
          selectableModels={selectableModels}
          availableTools={toolOptions.map((tool) => ({ name: tool.name, label: tool.label }))}
          availableSkills={skillOptions.map((skill) => skill.name)}
          onChange={setEditing}
          onClose={() => { editorRequestSequence.current += 1; setEditing(null); }}
          onSave={() => void handleSave()}
          saving={saving}
        />

        {loading ? (
          <div className="py-12 text-center text-[13px] text-muted-foreground">正在读取伙伴配置…</div>
        ) : partnersError && partners.length === 0 ? null : (
          <>
            {boss && (
              <section className="space-y-2.5">
                <h2 className="text-[13px] font-semibold tracking-tight text-foreground/90">主 Agent</h2>
                <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl bg-surface-recessed/70 p-5">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <OwlAvatar avatar={boss.avatar} size="md" />
                      <span className="text-[15px] font-semibold tracking-tight">{boss.name}</span>
                      <Badge variant="accent">主 Agent</Badge>
                      <Badge variant="neutral">{formatPartnerRuntime(boss.runtime)}</Badge>
                      {boss.model && (
                        <Badge variant="neutral">
                          {boss.model.provider}/{boss.model.modelId}
                        </Badge>
                      )}
                    </div>
                    <p className="text-[13px] leading-relaxed text-foreground/80">{boss.description}</p>
                    <div className="flex items-center gap-1.5 text-xs">
                      {healthChecking[boss.id] ? (
                        <RefreshCw className="size-3.5 animate-spin text-muted-foreground" />
                      ) : healthMap[boss.id]?.ok ? (
                        <CheckCircle2 className="size-3.5 text-success" />
                      ) : (
                        <XCircle className="size-3.5 text-warning" />
                      )}
                      <span className="text-muted-foreground">{healthChecking[boss.id] ? "正在检测…" : healthMap[boss.id]?.detail ?? "尚未检测"}</span>
                      {healthErrors[boss.id] && <span className="text-warning">{healthErrors[boss.id]}</span>}
                      {(healthErrors[boss.id] || healthMap[boss.id]?.unknown || (healthMap[boss.id] && !healthMap[boss.id]?.ok)) && (
                        <Button size="xs" variant="ghost" disabled={healthChecking[boss.id]} onClick={() => { const api = getJinnApi(); if (api) void checkPartnerHealth(boss, api); }}>重试</Button>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
                      onClick={() => void openEditor(boss)}
                    >
                      <Pencil className="size-3.5" />
                      编辑准则
                    </Button>
                    <Button
                      size="sm"
                      variant="default"
                      className="h-8 rounded-full px-3.5 text-xs"
                      onClick={() => void createNewThread({ partnerId: boss.id, title: "新对话" })}
                    >
                      <MessageSquare className="size-3.5" />
                      进入对话
                    </Button>
                  </div>
                </div>
              </section>
            )}

            <section className="space-y-2.5">
              <h2 className="text-[13px] font-semibold tracking-tight text-foreground/90">
                执行伙伴与本地工人 ({workers.length})
              </h2>
              <div className="grid gap-3 md:grid-cols-2">
                {workers.map((partner) => (
                  <PartnerCard
                    key={partner.id}
                    partner={partner}
                    deletePending={pendingPartners.has(partner.id)}
                    recentActiveJobCount={jobs.filter((job) => job.partnerId === partner.id && (job.status === "queued" || job.status === "running")).length}
                    recentPoolActiveJobCount={partner.resourcePoolId ? jobs.filter((job) => {
                      if (job.status !== "queued" && job.status !== "running") return false;
                      return partners.find((candidate) => candidate.id === job.partnerId)?.resourcePoolId === partner.resourcePoolId;
                    }).length : 0}
                    health={healthMap[partner.id]}
                    healthError={healthErrors[partner.id] ?? null}
                    healthChecking={healthChecking[partner.id] ?? false}
                    onRetryHealth={() => { const api = getJinnApi(); if (api) void checkPartnerHealth(partner, api); }}
                    onTestConnection={partner.runtime === "acp" ? () => { const api = getJinnApi(); if (api) void testPartnerConnection(partner, api); } : undefined}
                    onEdit={() => void openEditor(partner)}
                    onToggle={(checked) => void handleTogglePartner(partner, checked)}
                    onDirectChat={() =>
                      void createNewThread({
                        partnerId: partner.id,
                        title: partner.name,
                        ...(partner.defaultCwd?.trim() ? { workspacePath: partner.defaultCwd.trim() } : {}),
                      })
                    }
                    onDelegate={() =>
                      void createNewThread({
                        partnerId: "boss",
                        title: `委派 ${partner.name}`,
                        seedDraft: `请委派伙伴「${partner.name}」处理以下研发任务（请先确认我已选择对应工作目录）：\n`,
                      })
                    }
                    onDelete={() => handleRemovePartner(partner)}
                  />
                ))}
              </div>
            </section>

            {/* Recent Delegated Jobs (Boss-Hub verification trail) */}
            {jobs.length > 0 && (
              <PartnerJobList
                jobs={jobs}
                artifactsByJob={artifactsByJob}
                artifactErrors={artifactErrors}
                pendingJobIds={pendingJobs}
                expanded={showAllJobs}
                onShowMore={() => setShowAllJobs(true)}
                onInspectJob={(job) => openJobRuntime(job.id)}
                onCancelJob={(job) => void handleCancelJob(job)}
              />
            )}
          </>
        )}
    </PageShell>
  );
}
