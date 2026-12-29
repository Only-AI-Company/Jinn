import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import {
  type ModelSelection,
  type PartnerConfig,
  type PartnerRuntimeKind,
  type PartnerCapability,
  PARTNER_CAPABILITIES,
} from "@shared/domain";
import type { HostDiscoveredLocalAgent, HostPartnerRuntimeInfo } from "@shared/hostBridge";
import { ACP_RUNTIME_PRESETS, CLI_RUNTIME_PRESETS, findAcpPresetByCommand, findCliPresetById } from "@shared/runtimePresets";
import { OwlAvatar, OwlAvatarPicker } from "@/components/domains/OwlAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/cn";
import { formatPartnerCapability } from "@/lib/labels";
import { getJinnApi } from "@/lib/bridge";
import { describeProbeFailure } from "./probeFailure";
import type { ModelSummary } from "@shared/ipc";
import { findModeOption, findModelOption, type AcpAgentProbe } from "@shared/acpSessionConfig";

const FOLLOW_GLOBAL_MODEL = "__global__";
const RUNTIME_CAPABILITY_LABELS = [
  ["discoverAgents", "发现 Agent"], ["discoverModels", "发现模型"], ["launch", "启动任务"],
  ["send", "发送指令"], ["read", "读取结果"], ["wait", "等待状态"], ["cancel", "取消任务"],
  ["attachments", "传递附件"], ["approvalHandoff", "审批交接"], ["streamingEvents", "流式事件"],
] as const satisfies readonly (readonly [keyof NonNullable<HostPartnerRuntimeInfo["capabilities"]>, string])[];
/** The provider name an ACP partner's model choice is stored under; the modelId is the agent's own option value. */
const ACP_MODEL_PROVIDER = "acp";
/** The acpMode sentinel for "no choice": the agent runs its own default mode. */
const AGENT_DEFAULT_MODE = "__agent_default__";
const DEFAULT_NEW_PARTNER_NAME = "新专家伙伴";


function encodeModel(model: ModelSelection | null): string {
  return model ? `${model.provider}::${model.modelId}` : FOLLOW_GLOBAL_MODEL;
}

function decodeExtensionModel(value: string): ModelSelection | null {
  if (!value || value === FOLLOW_GLOBAL_MODEL) return null;
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return null;
  return { provider: value.slice(0, separator), modelId: value.slice(separator + 1) };
}

function decodeModel(value: string): ModelSelection | null {
  if (!value || value === FOLLOW_GLOBAL_MODEL) return null;
  const idx = value.indexOf("::");
  if (idx <= 0) return null;
  return { provider: value.slice(0, idx), modelId: value.slice(idx + 2) };
}

const BUILTIN_RUNTIME_IDS = new Set<PartnerRuntimeKind>(["pi-session", "acp", "cli"]);

export interface PartnerEditingDraft {
  readonly config: PartnerConfig;
  readonly prompt: string;
  /** False while a new partner is still only a draft. */
  readonly persisted: boolean;
}

export interface PartnerToolOption {
  readonly name: string;
  readonly label: string;
}

interface PartnerEditorDialogProps {
  readonly editing: PartnerEditingDraft | null;
  readonly runtimes: readonly HostPartnerRuntimeInfo[];
  readonly discoveredAgents?: readonly HostDiscoveredLocalAgent[];
  readonly onRescanAgents?: () => void;
  readonly runtimesError?: string | null;
  readonly selectableModels: readonly ModelSummary[];
  readonly availableTools?: readonly PartnerToolOption[];
  readonly availableSkills?: readonly string[];
  readonly onChange: (next: PartnerEditingDraft) => void;
  readonly onClose: () => void;
  readonly onSave: () => void;
  readonly saving?: boolean;
}

const NO_DISCOVERED: readonly HostDiscoveredLocalAgent[] = [];

/**
 * Compact key/value partner editor. User-facing choices stay visible in one vertical flow;
 * long-form persona and optional workspace controls use progressive disclosure. Runtime wiring
 * and internal tools/skills are managed by Jinn rather than exposed as manual configuration.
 */
export function PartnerEditorDialog({
  editing,
  runtimes,
  discoveredAgents = NO_DISCOVERED,
  onRescanAgents,
  runtimesError = null,
  selectableModels,
  availableTools = [],
  availableSkills = [],
  onChange,
  onClose,
  onSave,
  saving = false,
}: PartnerEditorDialogProps): ReactElement {
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [showMoreAgents, setShowMoreAgents] = useState(false);
  const [capabilitiesText, setCapabilitiesText] = useState("");


  const previousPartnerId = useRef<string | null>(null);
  const [probe, setProbe] = useState<AcpAgentProbe | null>(null);
  const [probeState, setProbeState] = useState<"idle" | "loading" | "error">("idle");
  const [probeError, setProbeError] = useState<string | null>(null);
  const probeRequestSeq = useRef(0);
  const editedIdentityFields = useRef({ name: false, description: false });
  const isBoss = editing?.config.role === "boss";
  const runtimeKind = editing?.config.runtime ?? "pi-session";
  const selectedRuntime = runtimes.find((runtime) => runtime.id === runtimeKind);
  const selectedCliPreset = findCliPresetById(editing?.config.cliPresetId) ?? CLI_RUNTIME_PRESETS.find((preset) => preset.command === editing?.config.acpCommand);
  const canEnforceReadOnly = runtimeKind === "pi-session" || runtimeKind === "acp" || runtimeKind === "cli";
  const extensionRuntimes = runtimes.filter((runtime) => !BUILTIN_RUNTIME_IDS.has(runtime.id));
  useEffect(() => {
    const partnerId = editing?.config.id ?? null;
    if (previousPartnerId.current === partnerId) return;
    previousPartnerId.current = partnerId;
    editedIdentityFields.current = { name: false, description: false };
    setCapabilitiesText((editing?.config.capabilities ?? []).join(", "));
    setAvatarPickerOpen(false);
    setShowMoreAgents(false);
  }, [editing?.config.id]);

  const copyCommand = async (cmd: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(cmd);
      toast.success(`已复制${label}：${cmd}`);
    } catch {
      toast.error(`复制${label}失败，请手动复制`);
    }
  };

  const openInstallDocs = (url: string): void => {
    void getJinnApi()?.browser.openExternal(url);
  };

  const probeSessionConfig = async (force: boolean): Promise<void> => {
    if (!editing) return;
    const requestSeq = ++probeRequestSeq.current;
    setProbeState("loading");
    setProbeError(null);
    try {
      const result = await getJinnApi()?.partners.probeSessionConfig(editing.config, force);
      if (probeRequestSeq.current !== requestSeq) return;
      if (!result) throw new Error("应用桥尚未就绪，无法读取。");
      setProbe(result);
      setProbeState("idle");
    } catch (error) {
      if (probeRequestSeq.current !== requestSeq) return;
      setProbe(null);
      setProbeError(error instanceof Error ? error.message : String(error));
      setProbeState("error");
    }
  };

  const connectionKey = JSON.stringify([editing?.config.id, editing?.config.runtime, editing?.config.acpCommand, editing?.config.acpArgs, editing?.config.acpSignInPaths]);
  useEffect(() => {
    probeRequestSeq.current += 1;
    setProbe(null);
    setProbeError(null);
    setProbeState("idle");
    // Opening the editor must never launch an external agent implicitly. Probe only on an
    // explicit click; the stored model/mode remain untouched until the user chooses otherwise.
    return () => { probeRequestSeq.current += 1; };
  }, [connectionKey]);
  const probedModelOption = probe ? findModelOption(probe.options) : null;
  const extensionModelOption = probedModelOption && probedModelOption.choices.length > 0 ? probedModelOption : null;
  const probedModeOption = probe ? findModeOption(probe.options) : null;
  const modeChoices = probedModeOption
    ? probedModeOption.choices.map((choice) => ({ value: choice.value, name: choice.name, current: choice.current }))
    : (probe?.modes ?? []).map((mode) => ({ value: mode.id, name: mode.name, current: mode.current }));

  const effectiveAgents: readonly HostDiscoveredLocalAgent[] =
    discoveredAgents.length > 0
      ? discoveredAgents
      : [
          ...ACP_RUNTIME_PRESETS.map((p) => ({
            presetId: p.id,
            name: p.name,
            description: p.description,
            runtime: "acp" as const,
            command: p.command,
            args: p.args,
            signInPaths: p.signInPaths,
            installed: false,
            resolvedPath: null,
            signInDetected: false,
            ...(p.installUrl ? { installUrl: p.installUrl } : {}),
            ...(p.installCommand ? { installCommand: p.installCommand } : {}),
            ...(p.loginCommand ? { loginCommand: p.loginCommand } : {}),
          })),
          ...CLI_RUNTIME_PRESETS.map((p) => ({
            presetId: p.id,
            name: p.name,
            description: p.description,
            runtime: "cli" as const,
            command: p.command,
            args: p.args,
            signInPaths: p.signInPaths,
            installed: false,
            resolvedPath: null,
            signInDetected: false,
            ...(p.installUrl ? { installUrl: p.installUrl } : {}),
            ...(p.installCommand ? { installCommand: p.installCommand } : {}),
            ...(p.loginCommand ? { loginCommand: p.loginCommand } : {}),
          })),
        ];

  const installedAgents = effectiveAgents.filter((a) => a.installed);
  const uninstalledAgents = effectiveAgents.filter((a) => !a.installed);

  const applyDiscoveredAgent = (agent: HostDiscoveredLocalAgent): void => {
    if (!editing) return;
    onChange({
      ...editing,
      config: {
        ...editing.config,
        runtime: agent.runtime,
        cliPresetId: agent.runtime === "cli" ? agent.presetId : null,
        acpCommand: agent.command,
        acpArgs: agent.args,
        acpSignInPaths: agent.signInPaths,
        ...(isAgentSelected(agent) ? {} : { model: null, acpMode: null }),
        ...(!editing.persisted && !editedIdentityFields.current.name
          ? { name: agent.name.replace(/（(?:ACP|CLI)）$/u, "") }
          : {}),
        ...(!editing.persisted && !editedIdentityFields.current.description
          ? { description: agent.description }
          : {}),
      },
    });
  };

  const isAgentSelected = (agent: HostDiscoveredLocalAgent): boolean => {
    if (!editing) return false;
    const rt = editing.config.runtime;
    if (rt !== agent.runtime) return false;
    if (agent.runtime === "cli") {
      return (
        editing.config.cliPresetId === agent.presetId ||
        (editing.config.acpCommand ?? "").trim() === agent.command
      );
    }
    const configuredCommand = (editing.config.acpCommand ?? "").trim();
    return configuredCommand === agent.command || findAcpPresetByCommand(configuredCommand)?.id === agent.presetId;
  };

  const selectedAgent = editing ? effectiveAgents.find(isAgentSelected) ?? null : null;

  const pickDefaultCwd = async (): Promise<void> => {
    if (!editing) return;
    const chosen = await getJinnApi()?.settings.pickDirectory();
    if (chosen) onChange({ ...editing, config: { ...editing.config, defaultCwd: chosen } });
  };

  return (
    <Dialog
      open={editing !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className={cn(
          "flex flex-col overflow-hidden transition-[max-width,height] duration-150",
          "h-[82vh] max-h-[90vh] sm:max-w-3xl",
        )}
      >
        {editing && (
          <>
            <DialogHeader className="gap-3 pb-2">
              <div className="flex items-center justify-between pr-6">
                <DialogTitle className="text-[15px] font-semibold">
                  {editing.persisted ? editing.config.name || "编辑伙伴" : "新建伙伴"}
                </DialogTitle>
                <Badge variant="neutral">{isBoss ? "主 Agent" : "执行伙伴"}</Badge>
              </div>
            </DialogHeader>

            <DialogBody
              className="flex flex-col gap-4 overflow-y-auto"
            >
              {/* Identity and user-facing runtime selection */}
              <>
                  {/* Identity: compact avatar button + name + description */}
                  <div className="space-y-2.5">
                    <div className="flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() => setAvatarPickerOpen((v) => !v)}
                        title="点击更换头像"
                        aria-label="更换伙伴头像"
                        className="group relative mt-0.5 shrink-0 rounded-2xl ring-offset-background transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <OwlAvatar avatar={editing.config.avatar} size="lg" />
                        <span className="pointer-events-none absolute inset-x-0 bottom-0 rounded-b-2xl bg-black/55 py-0.5 text-center text-[9px] text-white opacity-0 transition-opacity group-hover:opacity-100">
                          更换
                        </span>
                      </button>

                      <div className="min-w-0 flex-1 divide-y divide-border/60">
                        <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-3 py-1.5">
                          <label htmlFor="partner-name" className="text-xs text-muted-foreground">名称</label>
                          <Input id="partner-name" aria-label="伙伴名称" size="sm" value={editing.config.name} onChange={(e) => { editedIdentityFields.current.name = true; onChange({ ...editing, config: { ...editing.config, name: e.target.value } }); }} placeholder="伙伴名称" className="border-transparent bg-transparent font-medium shadow-none focus-visible:border-input focus-visible:bg-background" />
                        </div>
                        <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-3 py-1.5">
                          <label htmlFor="partner-description" className="text-xs text-muted-foreground">职责</label>
                          <Input id="partner-description" aria-label="职责简介" size="sm" value={editing.config.description} onChange={(e) => { editedIdentityFields.current.description = true; onChange({ ...editing, config: { ...editing.config, description: e.target.value } }); }} placeholder="一句话说明这个伙伴负责什么" className="border-transparent bg-transparent shadow-none focus-visible:border-input focus-visible:bg-background" />
                        </div>
                      </div>
                    </div>

                    {avatarPickerOpen && (
                      <div className="rounded-xl border border-border bg-surface-recessed/70 p-2.5">
                        <div className="mb-2 flex justify-end">
                          <Button type="button" size="xs" variant="ghost" onClick={() => { onChange({ ...editing, config: { ...editing.config, avatar: null } }); setAvatarPickerOpen(false); }}>清除头像</Button>
                        </div>
                        <OwlAvatarPicker
                          value={editing.config.avatar}
                          onChange={(next) => {
                            onChange({ ...editing, config: { ...editing.config, avatar: next } });
                            setAvatarPickerOpen(false);
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {/* Agent selection: Jinn owns protocol wiring and dependency resolution. */}
                  {!isBoss && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-medium text-foreground">Agent</label>
                        <div className="flex items-center gap-2">
                          {uninstalledAgents.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setShowMoreAgents((v) => !v)}
                              className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                            >
                              {showMoreAgents ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                              <span>更多未安装 ({uninstalledAgents.length})</span>
                            </button>
                          )}

                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            onChange({
                              ...editing,
                              config: { ...editing.config, runtime: "pi-session", cliPresetId: null },
                            })
                          }
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                            runtimeKind === "pi-session"
                              ? "border-primary bg-primary/10 font-medium text-foreground"
                              : "border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground",
                          )}
                        >
                          <span className="size-1.5 rounded-full bg-success" />
                          <span>内置 Pi 引擎</span>
                        </button>

                        {extensionRuntimes.map((runtime) => (
                          <button
                            key={runtime.id}
                            type="button"
                            aria-label={`选择 ${runtime.name} 伙伴扩展`}
                            title={runtime.detail}
                            onClick={() =>
                              onChange({
                                ...editing,
                                config: {
                                  ...editing.config,
                                  runtime: runtime.id,
                                  runtimeServerId: editing.config.runtime === runtime.id ? editing.config.runtimeServerId ?? null : null,
                                  model: editing.config.runtime === runtime.id ? editing.config.model : null,
                                  cliPresetId: null,
                                },
                              })
                            }
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                              runtimeKind === runtime.id
                                ? "border-primary bg-primary/10 font-medium text-foreground"
                                : "border-border bg-background text-foreground/85 hover:border-foreground/30",
                            )}
                          >
                            <span className={cn("size-1.5 rounded-full", runtime.available ? "bg-success" : "bg-warning")} />
                            <span>{runtime.name}</span>
                          </button>
                        ))}

                        {installedAgents.map((agent) => {
                          const active = isAgentSelected(agent);
                          return (
                            <button
                              key={agent.presetId}
                              type="button"
                              aria-label={`填入 ${agent.name} 的启动方式`}
                              title={`${agent.description}\n路径：${agent.resolvedPath ?? agent.command}`}
                              onClick={() => applyDiscoveredAgent(agent)}
                              className={cn(
                                "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                                active
                                  ? "border-primary bg-primary/10 font-medium text-foreground"
                                  : "border-border bg-background text-foreground/85 hover:border-foreground/30",
                              )}
                            >
                              <span
                                className={cn(
                                  "size-1.5 rounded-full",
                                  agent.signInDetected ? "bg-success" : "bg-warning",
                                )}
                              />
                              <span>{agent.name}</span>
                            </button>
                          );
                        })}
                      </div>

                      {showMoreAgents && uninstalledAgents.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {uninstalledAgents.map((agent) => {
                            const active = isAgentSelected(agent);
                            return (
                              <button
                                key={agent.presetId}
                                type="button"
                                aria-label={`填入 ${agent.name} 的启动方式`}
                                onClick={() => applyDiscoveredAgent(agent)}
                                className={cn(
                                  "inline-flex items-center gap-1.5 rounded-lg border border-dashed px-2.5 py-1 text-[11px] transition-colors",
                                  active
                                    ? "border-primary bg-primary/10 text-foreground"
                                    : "border-border bg-surface-recessed/50 text-muted-foreground hover:text-foreground",
                                )}
                              >
                                <span>{agent.name}</span>
                                <span className="text-[10px] opacity-65">未安装</span>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {/* Progressive setup guidance: ONLY appears when the selected agent needs install or login */}
                      {selectedAgent && !selectedAgent.installed && (
                        <div className="space-y-2 rounded-xl border border-warning/35 bg-warning/5 px-3 py-2.5 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-foreground/90">
                              本机未检测到 <code className="font-mono text-[11px]">{selectedAgent.command}</code>，安装后即可使用。
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {selectedAgent.installCommand && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  onClick={() => void copyCommand(selectedAgent.installCommand!, "安装命令")}
                                >
                                  <Copy className="size-3" />
                                  复制安装命令
                                </Button>
                              )}
                              {selectedAgent.installUrl && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  onClick={() => openInstallDocs(selectedAgent.installUrl!)}
                                >
                                  <ExternalLink className="size-3" />
                                  安装文档
                                </Button>
                              )}
                              {onRescanAgents && (
                                <Button type="button" size="xs" variant="ghost" onClick={onRescanAgents}>
                                  <RefreshCw className="size-3" />
                                  重新扫描
                                </Button>
                              )}
                            </div>
                          </div>
                          {selectedAgent.installCommand && (
                            <code className="block overflow-x-auto rounded-md bg-background/80 px-2.5 py-1.5 font-mono text-[11px] text-foreground/85 select-all">
                              {selectedAgent.installCommand}
                            </code>
                          )}
                        </div>
                      )}

                      {selectedAgent && selectedAgent.installed && !selectedAgent.signInDetected && runtimeKind !== "acp" && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/5 px-3 py-2 text-xs">
                          <span className="text-foreground/90">
                            未检测到本地登录态
                            {selectedAgent.loginCommand ? (
                              <>
                                ，请先在终端运行{" "}
                                <code className="font-mono text-[11px]">{selectedAgent.loginCommand}</code>
                              </>
                            ) : (
                              "，请先在本机完成登录"
                            )}
                            。
                          </span>
                          <div className="flex items-center gap-1.5">
                            {selectedAgent.loginCommand && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => void copyCommand(selectedAgent.loginCommand!, "登录命令")}
                              >
                                <Copy className="size-3" />
                                复制登录命令
                              </Button>
                            )}
                            {onRescanAgents && (
                              <Button type="button" size="xs" variant="ghost" onClick={onRescanAgents}>
                                <RefreshCw className="size-3" />
                                重新扫描
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Model section: only rendered when the active runtime actually configures models here */}
                  {runtimeKind === "pi-session" && (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">专属模型</label>
                      <Select
                        value={encodeModel(editing.config.model)}
                        onValueChange={(v) =>
                          onChange({
                            ...editing,
                            config: { ...editing.config, model: decodeModel(v) },
                          })
                        }
                      >
                        <SelectTrigger size="sm" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={FOLLOW_GLOBAL_MODEL}>跟随全局默认模型</SelectItem>
                          {selectableModels.map((m) => (
                            <SelectItem key={`${m.provider}::${m.modelId}`} value={`${m.provider}::${m.modelId}`}>
                              {m.name} ({m.providerName})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {(() => {
                        const chosen = editing.config.model ?? null;
                        const modelMeta = chosen
                          ? selectableModels.find((m) => m.provider === chosen.provider && m.modelId === chosen.modelId)
                          : null;
                        const levels = modelMeta?.thinkingLevels ?? [];
                        if (!chosen || levels.length === 0) return null;
                        return (
                          <p className="text-[11px] text-muted-foreground">
                            支持思考档位：{levels.join("、")}
                          </p>
                        );
                      })()}
                    </div>
                  )}

                  {runtimeKind === "cli" && selectedCliPreset?.modelFlag && (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">专属模型</label>
                      <Input
                        aria-label="CLI 专属模型 ID"
                        size="sm"
                        value={editing.config.model?.modelId ?? ""}
                        placeholder="留空使用代理默认模型"
                        onChange={(event) => onChange({
                          ...editing,
                          config: {
                            ...editing.config,
                            model: event.target.value.trim() ? { provider: "cli", modelId: event.target.value.trim() } : null,
                          },
                        })}
                      />
                      <p className="text-[11px] text-muted-foreground">此 CLI 通过 {selectedCliPreset.modelFlag} 接收原生模型 ID，可直接输入 CLI 支持的值。</p>
                    </div>
                  )}

                  {!BUILTIN_RUNTIME_IDS.has(runtimeKind) && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-medium text-foreground">伙伴扩展能力</label>
                        <Button type="button" size="xs" variant="outline" disabled={probeState === "loading"} onClick={() => void probeSessionConfig(true)}>
                          {probeState === "loading" ? "检测中…" : probe ? "刷新能力" : "检测能力"}
                        </Button>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        外部连接和授权由「设置 → 插件 → 对应扩展」管理。连接完成后，回到这里检测模型与能力。
                      </p>
                      {selectedRuntime?.capabilities && (
                        <div className="rounded-lg bg-surface-recessed/70 px-3 py-2 text-[11px]">
                          <div className="font-medium text-foreground/85">Runtime 契约能力</div>
                          <div className="mt-1 text-muted-foreground">
                            支持：{RUNTIME_CAPABILITY_LABELS.filter(([key]) => selectedRuntime.capabilities?.[key]).map(([, label]) => label).join("、") || "无"}
                          </div>
                          <div className="mt-0.5 text-muted-foreground">
                            不支持：{RUNTIME_CAPABILITY_LABELS.filter(([key]) => !selectedRuntime.capabilities?.[key]).map(([, label]) => label).join("、") || "无"}
                          </div>
                        </div>
                      )}
                      {probeState === "error" && <p role="alert" className="text-[11px] text-warning">能力检测失败：{probeError ?? "未知错误"}</p>}
                      {probe && <p className="text-[11px] text-success">扩展可用{probe.agent?.name ? ` · ${probe.agent.name}` : ""}</p>}
                      {probe && !extensionModelOption && <p className="text-[11px] text-muted-foreground">扩展未提供可选模型目录，将使用其默认模型。</p>}
                      {probe && extensionModelOption && (() => {
                        const configured = editing.config.model;
                        const configuredValue = configured ? `${configured.provider}/${configured.modelId}` : FOLLOW_GLOBAL_MODEL;
                        const inList = configured !== null && extensionModelOption.choices.some((choice) => choice.value === configuredValue);
                        return (
                          <Select value={configuredValue} onValueChange={(value) => onChange({ ...editing, config: { ...editing.config, model: decodeExtensionModel(value) } })}>
                            <SelectTrigger size="sm" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value={FOLLOW_GLOBAL_MODEL}>使用扩展当前默认模型</SelectItem>
                              {configured && !inList && <SelectItem value={configuredValue}>保留已配置模型（当前目录未列出）</SelectItem>}
                              {extensionModelOption.choices.map((choice) => <SelectItem key={choice.value} value={choice.value}>{choice.name}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        );
                      })()}
                    </div>
                  )}

                  {runtimeKind === "acp" && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-medium text-foreground">模型与权限</label>
                        {(probeState === "error" || Boolean(probedModelOption) || probe === null) && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={probeState === "loading"}
                            aria-label="刷新代理模型清单"
                            onClick={() => void probeSessionConfig(true)}
                          >
                            {probeState === "loading" ? "连接/读取中…" : probeState === "error" ? "重试连接" : probe === null ? "连接并检测" : "刷新模型"}
                          </Button>
                        )}
                      </div>
                      {probeState === "error" && (() => {
                        const raw = probeError ?? "未知错误";
                        const presentation = describeProbeFailure(raw);
                        const command = presentation.command === "login"
                          ? selectedAgent?.loginCommand
                          : presentation.command === "install" ? selectedAgent?.installCommand : undefined;
                        return (
                          <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/5 p-3">
                            <p className="text-xs font-medium text-warning">{presentation.title}</p>
                            <p className="text-[11px] leading-relaxed text-foreground/80">{presentation.summary}</p>
                            <div className="flex flex-wrap items-center gap-2">
                              {command && <><code className="break-all text-[11px] select-all">{command}</code><Button type="button" size="xs" variant="outline" onClick={() => void copyCommand(command, presentation.command === "login" ? "登录命令" : "安装命令")}>复制{presentation.command === "login" ? "登录" : "安装"}命令</Button></>}
                              {selectedAgent?.installUrl && <Button type="button" size="xs" variant="ghost" onClick={() => openInstallDocs(selectedAgent.installUrl!)}>接入文档</Button>}
                              <Button type="button" size="xs" variant="ghost" onClick={() => { void navigator.clipboard.writeText(raw).then(() => toast.success("已复制原始诊断信息"), () => toast.error("复制失败")); }}>复制诊断</Button>
                            </div>
                            <details className="text-[11px] text-muted-foreground">
                              <summary className="cursor-pointer select-none">查看原始诊断</summary>
                              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-background/70 p-2 font-mono">{raw}</pre>
                            </details>
                          </div>
                        );
                      })()}
                      {!probe && probeState === "idle" && <p className="text-[11px] text-muted-foreground">点击「连接并检测」会启动本机 ACP Agent。若代理只公布一种 ACP Agent 登录方式，Jinn 会按协议自动发起认证；多个选项或 terminal 交互式认证会明确提示，不会擅自选择。</p>}
                      {probe && <p className="text-[11px] text-success">连接成功{probe.agent?.name ? ` · ${probe.agent.name}` : ""}{probe.agent?.version ? ` ${probe.agent.version}` : ""}</p>}
                      {probe && !probedModelOption && <p className="text-[11px] text-muted-foreground">模型由代理自行管理，使用其默认模型。</p>}
                      {probe && modeChoices.length === 0 && <p className="text-[11px] text-muted-foreground">权限模式由代理自行管理。</p>}
                      {probe && modeChoices.length === 0 && editing.config.acpMode && <p className="text-[11px] text-muted-foreground">已配置权限模式：{editing.config.acpMode}（当前未探测到可选模式，配置仍保留）</p>}
                      {probe && probedModelOption && (() => {
                        const configuredModel =
                          editing.config.model?.provider === ACP_MODEL_PROVIDER ? editing.config.model.modelId : null;
                        const inList =
                          configuredModel !== null &&
                          probedModelOption.choices.some((choice) => choice.value === configuredModel);
                        return (
                          <Select
                            value={encodeModel(editing.config.model)}
                            onValueChange={(v) =>
                              onChange({
                                ...editing,
                                config: { ...editing.config, model: decodeModel(v) },
                              })
                            }
                          >
                            <SelectTrigger size="sm" className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={FOLLOW_GLOBAL_MODEL}>
                                跟随代理默认模型（{probedModelOption.current ?? "未知"}）
                              </SelectItem>
                              {configuredModel !== null && !inList && (
                                <SelectItem value={`${ACP_MODEL_PROVIDER}::${configuredModel}`}>
                                  已配置：{configuredModel}（不在当前清单）
                                </SelectItem>
                              )}
                              {probedModelOption.choices.map((choice) => (
                                <SelectItem key={choice.value} value={`${ACP_MODEL_PROVIDER}::${choice.value}`}>
                                  {choice.name}
                                  {choice.current ? "（当前）" : ""}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        );
                      })()}
                      {!probe && probeState === "idle" && editing.config.model && editing.persisted && (
                        <p className="text-[11px] text-muted-foreground">已配置模型：{editing.config.model.modelId}</p>
                      )}
                      {probe && modeChoices.length > 0 && (
                        <Select
                          value={editing.config.acpMode ?? AGENT_DEFAULT_MODE}
                          onValueChange={(v) => {
                            onChange({ ...editing, config: { ...editing.config, acpMode: v === AGENT_DEFAULT_MODE ? null : v } });
                          }}
                        >
                          <SelectTrigger size="sm" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={AGENT_DEFAULT_MODE}>
                              权限模式：跟随代理默认{probedModeOption?.current ? `（${probedModeOption.current}）` : ""}
                            </SelectItem>
                            {editing.config.acpMode !== null &&
                              editing.config.acpMode !== undefined &&
                              !modeChoices.some((choice) => choice.value === editing.config.acpMode) && (
                                <SelectItem value={editing.config.acpMode}>
                                  已配置：{editing.config.acpMode}（不在当前清单）
                                </SelectItem>
                              )}
                            {modeChoices.map((choice) => (
                              <SelectItem key={choice.value} value={choice.value}>
                                {choice.name}
                                {choice.current ? "（当前）" : ""}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      {probeState === "idle" && !probe && editing.config.acpMode && <p className="text-[11px] text-muted-foreground">已配置权限模式：{editing.config.acpMode}（连接后可核对代理清单）</p>}
                    </div>
                  )}

              </>

              <details className="group rounded-lg border border-border/70">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2.5 text-sm hover:bg-surface-recessed/50">
                  <span className="font-medium">人设与行为准则</span>
                  <span className="text-xs text-muted-foreground">多行内容 · 展开编辑</span>
                </summary>
                <div className="space-y-2 border-t border-border/60 p-3">
                  <p className="text-[11px] text-muted-foreground">描述伙伴的职责、工作方法和交付标准。存储位置由 Jinn 自动管理，无需配置文件路径。</p>
                  <Textarea
                    aria-label="伙伴人设与行为准则"
                    value={editing.prompt}
                    onChange={(e) => onChange({ ...editing, prompt: e.target.value })}
                    placeholder="输入该伙伴的职责边界、输出格式和工作方法…"
                    className="min-h-[220px] resize-y font-mono text-xs leading-relaxed"
                  />
                </div>
              </details>

              {!isBoss && (
                <details className="group rounded-lg border border-border/70">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2.5 text-sm hover:bg-surface-recessed/50">
                    <span className="font-medium">权限与工作范围</span>
                    <span className="text-xs text-muted-foreground">可选配置 · 默认收起</span>
                  </summary>
                  <div className="space-y-4 border-t border-border/60 p-3">
                    {canEnforceReadOnly ? (
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="text-xs font-medium text-foreground">{editing.config.readOnlyWorkspace === true ? "强制只读" : "工作区写入权限"}</div>
                          <p className="text-[11px] text-muted-foreground">启用后由所选运行时强制隔离工作区写入；无法启用只读隔离时任务会被拒绝启动。</p>
                        </div>
                        <Switch checked={editing.config.readOnlyWorkspace === true} aria-label="限制为只读权限" onCheckedChange={(checked) => onChange({ ...editing, config: { ...editing.config, readOnlyWorkspace: checked } })} />
                      </div>
                    ) : editing.config.readOnlyWorkspace === true ? (
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11px] text-warning">当前扩展未声明强制只读隔离；只读要求仍生效且不可启动任务，直到运行时提供隔离或你关闭该要求。</p>
                        <Button type="button" size="xs" variant="outline" onClick={() => onChange({ ...editing, config: { ...editing.config, readOnlyWorkspace: false } })}>关闭只读要求</Button>
                      </div>
                    ) : (
                      <p className="text-[11px] text-muted-foreground">当前运行时不提供强制只读沙箱；任务使用该运行时原生权限，不会标记为只读。</p>
                    )}
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">默认工作目录</label>
                      <div className="flex items-center gap-1.5">
                        <Input
                          aria-label="伙伴默认工作目录"
                          size="sm"
                          value={editing.config.defaultCwd ?? ""}
                          onChange={(event) => onChange({ ...editing, config: { ...editing.config, defaultCwd: event.target.value.trim() ? event.target.value : null } })}
                          placeholder="留空则使用当前工作区"
                          className="min-w-0 flex-1 font-mono text-xs"
                        />
                        <Button type="button" size="xs" variant="secondary" onClick={() => void pickDefaultCwd()}>选择</Button>
                        {editing.config.defaultCwd && <Button type="button" size="xs" variant="ghost" onClick={() => onChange({ ...editing, config: { ...editing.config, defaultCwd: null } })}>清除</Button>}
                      </div>
                    </div>
                    {(runtimeKind === "acp" || runtimeKind === "cli") && (
                      <details className="rounded-lg border border-border/70">
                        <summary className="cursor-pointer px-3 py-2 text-xs font-medium">自定义启动配置</summary>
                        <div className="space-y-2 border-t border-border/60 p-3">
                          <label className="block space-y-1 text-[11px] text-muted-foreground">
                            <span>命令</span>
                            <Input
                              aria-label="伙伴启动命令"
                              size="sm"
                              value={editing.config.acpCommand ?? ""}
                              onChange={(event) => onChange({
                                ...editing,
                                config: {
                                  ...editing.config,
                                  acpCommand: event.target.value,
                                  cliPresetId: null,
                                  acpSignInPaths: [],
                                  model: null,
                                  acpMode: null,
                                  runtimeServerId: null,
                                },
                              })}
                            />
                          </label>
                          <label className="block space-y-1 text-[11px] text-muted-foreground">
                            <span>启动参数（每行一个参数）</span>
                            <Textarea
                              aria-label="伙伴启动参数"
                              className="min-h-20 font-mono text-xs"
                              value={(editing.config.acpArgs ?? []).join("\n")}
                              onChange={(event) => onChange({
                                ...editing,
                                config: { ...editing.config, acpArgs: event.target.value.split(/\r?\n/u) },
                              })}
                            />
                          </label>
                        </div>
                      </details>
                    )}
                    <div className="space-y-2 border-t border-border/60 pt-3">
                      <label className="block space-y-1 text-[11px] text-muted-foreground">
                        <span>能力标签（逗号分隔）</span>
                        <Input
                          aria-label="伙伴能力标签"
                          size="sm"
                          value={capabilitiesText}
                          placeholder={PARTNER_CAPABILITIES.join(", ")}
                          onChange={(event) => {
                            setCapabilitiesText(event.target.value);
                            onChange({
                              ...editing,
                              config: {
                                ...editing.config,
                                capabilities: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) as readonly PartnerCapability[],
                              },
                            });
                          }}
                        />
                      </label>
                      <label className="block space-y-1 text-[11px] text-muted-foreground">
                        <span>资源池</span>
                        <Input
                          aria-label="伙伴资源池"
                          size="sm"
                          value={editing.config.resourcePoolId ?? ""}
                          placeholder="留空表示未指定"
                          onChange={(event) => onChange({
                            ...editing,
                            config: { ...editing.config, resourcePoolId: event.target.value.trim() || null },
                          })}
                        />
                      </label>
                    </div>
                    {runtimeKind === "pi-session" && (
                      <div className="space-y-3 border-t border-border/60 pt-3">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <div className="text-xs font-medium">允许使用已配置 MCP</div>
                            <p className="text-[11px] text-muted-foreground">该开关仅影响 Pi 会话。</p>
                          </div>
                          <Switch
                            aria-label="允许使用 MCP"
                            checked={editing.config.allowMcp !== false}
                            onCheckedChange={(checked) => onChange({
                              ...editing,
                              config: { ...editing.config, allowMcp: checked },
                            })}
                          />
                        </div>
                        {editing.config.role === "worker" && (
                          <div>
                            <div className="mb-1 text-xs font-medium">只读背景授权</div>
                            <p className="mb-2 text-[11px] text-muted-foreground">可独立收窄知识、资产与产物读取；写入和管理工具不受此项授权。</p>
                            <div className="flex flex-wrap gap-2">
                              {(["knowledge", "assets", "artifacts"] as const).map((grant) => {
                                const grants = editing.config.workerReadGrants ?? ["knowledge", "assets", "artifacts"];
                                const enabled = grants.includes(grant);
                                return (
                                  <label key={grant} className="flex items-center gap-1.5 text-[11px]">
                                    <input
                                      type="checkbox"
                                      checked={enabled}
                                      onChange={(event) => {
                                        const next = new Set<"knowledge" | "assets" | "artifacts">(grants);
                                        if (event.target.checked) next.add(grant);
                                        else next.delete(grant);
                                        onChange({ ...editing, config: { ...editing.config, workerReadGrants: [...next] } });
                                      }}
                                    />
                                    {grant === "knowledge" ? "知识" : grant === "assets" ? "资产" : "产物"}
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        {editing.config.role === "worker" && (
                          <div>
                            <div className="mb-1 text-xs font-medium">工具与技能</div>
                            <p className="mb-2 text-[11px] text-muted-foreground">空白名单表示继承会话默认能力。显式选择会收窄本伙伴范围。</p>
                            {availableTools.length > 0 && (
                              <div className="mb-2 flex flex-wrap gap-2">
                                {availableTools.map((tool) => {
                                  const selected = editing.config.allowedTools?.includes(tool.name) ?? false;
                                  return (
                                    <label key={tool.name} className="flex items-center gap-1.5 text-[11px]" title={tool.name}>
                                      <input
                                        type="checkbox"
                                        checked={selected}
                                        onChange={(event) => {
                                          const next = new Set(editing.config.allowedTools ?? []);
                                          if (event.target.checked) next.add(tool.name);
                                          else next.delete(tool.name);
                                          onChange({ ...editing, config: { ...editing.config, allowedTools: [...next] } });
                                        }}
                                      />
                                      {tool.label}
                                    </label>
                                  );
                                })}
                              </div>
                            )}
                            {editing.config.allowedTools !== null && (
                              <Button type="button" size="xs" variant="ghost" onClick={() => onChange({
                                ...editing,
                                config: { ...editing.config, allowedTools: null },
                              })}>
                                恢复继承工具
                              </Button>
                            )}
                            {availableSkills.length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-2">
                                {availableSkills.map((skill) => {
                                  const selected = editing.config.defaultSkills.includes(skill);
                                  return (
                                    <label key={skill} className="flex items-center gap-1.5 text-[11px]">
                                      <input
                                        type="checkbox"
                                        checked={selected}
                                        onChange={(event) => {
                                          const next = new Set(editing.config.defaultSkills);
                                          if (event.target.checked) next.add(skill);
                                          else next.delete(skill);
                                          onChange({ ...editing, config: { ...editing.config, defaultSkills: [...next] } });
                                        }}
                                      />
                                      {skill}
                                    </label>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                    {runtimesError && <p className="text-[11px] text-warning">运行适配信息暂不可用：{runtimesError}</p>}
                  </div>
                </details>
              )}
            </DialogBody>

            <DialogFooter>
              <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>
                取消
              </Button>
              <Button
                size="sm"
                variant="default"
                disabled={!editing.config.name.trim() || saving}
                onClick={onSave}
              >
                {saving ? "保存中…" : "保存"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
