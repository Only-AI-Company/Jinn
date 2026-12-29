import { ArrowRight, ChevronLeft, Download, FileCode2, KeyRound, Lock, RefreshCw, ShieldCheck } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import type { ManagedExtensionDetail } from "@shared/pluginManagement";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";
import { formatExtensionDisplayName, formatExtensionStatus, formatHostFacet } from "@/lib/labels";
import { ExtensionIconTile } from "./ExtensionIconTile";
import { ExtensionConfigPanel } from "./ExtensionConfigPanel";
import { ToolDetailList } from "./ToolDetailList";
import { EXTENSION_SOURCE_BADGES } from "./extensionFilters";

interface PluginDetailViewProps {
  readonly detail: ManagedExtensionDetail;
  readonly hasUpdate: boolean;
  readonly updating: boolean;
  readonly onBack: () => void;
  readonly onToggle: (checked: boolean) => void;
  readonly onUpdate: () => void;
  readonly onUninstall: () => void;
  readonly onRemove: () => void;
  readonly onDeleteLocal: () => void;
  readonly onOpenLocal: () => void;
  readonly onRetryInstall: () => void;
  readonly onGoToInbox: () => void;
  readonly onConfigUpdated: () => Promise<void>;
  /** Opens the unified skill detail in the skills section for a skill this package ships. */
  readonly onOpenSkill?: (skillPath: string) => void;
}

function InfoRow({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }): ReactElement {
  return (
    <div className="flex min-w-0 gap-2">
      <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 break-all text-foreground", mono && "font-mono text-[11px]")}>{value}</dd>
    </div>
  );
}

/** One plugin, everything the listing leaves out: metadata, tools, skills, permissions and removal. */
export function PluginDetailView({
  detail,
  hasUpdate,
  updating,
  onBack,
  onToggle,
  onUpdate,
  onUninstall,
  onRemove,
  onDeleteLocal,
  onOpenLocal,
  onRetryInstall,
  onGoToInbox,
  onConfigUpdated,
  onOpenSkill,
}: PluginDetailViewProps): ReactElement {
  const { info, tools, skills, inboxSource, configPanel } = detail;
  const displayName = formatExtensionDisplayName(info);
  const builtin = info.sourceKind === "jinn-builtin";
  const official = info.sourceKind === "official-optional" && info.configured;
  const local = info.sourceKind === "local-extension";
  const uninstallable = info.sourceKind === "community-package" && info.configured && !info.locked;
  const trusted = builtin || info.sourceKind === "official-optional";
  const statusVariant =
    info.status === "ready"
      ? "success"
      : info.status === "error"
        ? "danger"
        : info.status === "configured"
          ? "accent"
          : "neutral";

  return (
    <div className="space-y-5">
      <Button
        variant="ghost"
        size="sm"
        onClick={onBack}
        className="-ml-2 gap-1 text-xs font-normal text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="size-4" />
        返回插件列表
      </Button>

      <div className="space-y-3">
        <div className="flex items-start gap-3">
          <ExtensionIconTile sourceKind={info.sourceKind} className="mt-0.5" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[18px] font-semibold">{displayName}</h2>
              {info.version && <Badge variant="neutral">v{info.version}</Badge>}
              <Badge variant={info.sourceKind === "official-optional" ? "accent" : "neutral"}>
                {EXTENSION_SOURCE_BADGES[info.sourceKind]}
              </Badge>
              <Badge variant={statusVariant}>{formatExtensionStatus(info)}</Badge>
              {hasUpdate && <Badge variant="accent">有更新</Badge>}
              {info.locked && <Badge variant="neutral">核心保护</Badge>}
            </div>
            {info.description && <p className="text-xs leading-relaxed text-muted-foreground">{info.description}</p>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {info.locked ? (
            // Said here rather than left to a missing switch: this one is kept on, and why.
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Lock className="size-3.5" />
              核心保护：这是 Jinn 的安全边界，始终启用，不能停用。
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <div className="flex items-center gap-1.5">
                <Switch checked={info.enabled} aria-label={`启停 ${displayName}`} onCheckedChange={onToggle} />
                <span className="text-xs text-muted-foreground">{info.enabled ? "已启用" : "已停用"}</span>
              </div>
              {/* A conversation is assembled anew on its next message, and that is when it sees the change; a turn already running keeps the set it started with. */}
              <span className="text-[11px] text-muted-foreground">启停变更从下次组装起生效。</span>
            </div>
          )}
          {hasUpdate && (
            <Button size="sm" variant="default" disabled={updating} onClick={onUpdate}>
              <Download className="size-3.5" />
              {updating ? "更新中…" : "更新"}
            </Button>
          )}
          {info.errorKind === "install" && (
            <Button size="sm" variant="secondary" onClick={onRetryInstall}>
              <RefreshCw className="size-3.5" />
              重试安装
            </Button>
          )}
          {local && (
            <Button size="sm" variant="secondary" onClick={onOpenLocal}>
              <FileCode2 className="size-3.5" />
              打开文件
            </Button>
          )}
        </div>
        {info.errorMessage && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
            {info.errorMessage}
          </div>
        )}
        {info.warningMessage && (
          <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-warning">
            {info.warningMessage}
          </div>
        )}
      </div>

      <section className="space-y-2.5 rounded-2xl bg-surface-recessed/70 p-5">
        <h3 className="text-[13px] font-semibold">关于</h3>
        <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
          {displayName !== info.name && <InfoRow label="包名" value={info.name} mono />}
          {info.author && <InfoRow label="作者" value={info.author} />}
          {info.homepage && <InfoRow label="主页" value={info.homepage} mono />}
          {info.license && <InfoRow label="许可证" value={info.license} />}
          {detail.installSource && <InfoRow label="安装来源" value={detail.installSource} mono />}
          {detail.installedPath && <InfoRow label="安装位置" value={detail.installedPath} mono />}
        </dl>
        {!info.author && !info.homepage && !info.license && !detail.installSource && !detail.installedPath && (
          <p className="text-[11px] text-muted-foreground">这个插件没有提供更多元数据。</p>
        )}
      </section>

      <section className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5">
        <h3 className="text-[13px] font-semibold">能力</h3>

        <div className="space-y-1">
          <div className="text-xs font-medium">工具（{tools.length}）</div>
          <ToolDetailList
            tools={tools.map((tool) => ({ ...tool, extensionId: info.id }))}
            emptyText="没有注册工具。"
          />
        </div>

        <div className="space-y-1">
          <div className="text-xs font-medium">技能（{skills.length}）</div>
          {skills.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">没有附带技能。</p>
          ) : (
            <div className="space-y-1">
              {skills.map((skill) => (
                <div key={skill.path} className="flex items-start justify-between gap-3 rounded-lg border border-border px-3 py-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium break-all">{skill.name}</div>
                    {skill.description && (
                      <p className="text-[11px] leading-relaxed text-muted-foreground">{skill.description}</p>
                    )}
                    <p className="font-mono text-[10px] break-all text-muted-foreground">{skill.path}</p>
                  </div>
                  {onOpenSkill && (
                    <Button
                      size="xs"
                      variant="secondary"
                      aria-label={`查看技能 ${skill.name}`}
                      onClick={() => onOpenSkill(skill.path)}
                    >
                      查看技能
                      <ArrowRight className="size-3" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {inboxSource && (
          <div className="rounded-lg border border-border px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium">收件箱来源</span>
              <span className="text-xs">{inboxSource.name}</span>
              <Badge variant={inboxSource.connected ? "success" : "warning"}>
                {inboxSource.connected ? "已连接" : "未连接"}
              </Badge>
              {inboxSource.accountSummary && (
                <span className="text-[11px] text-muted-foreground">{inboxSource.accountSummary}</span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-muted-foreground">
                {inboxSource.lastSyncAt ? `上次同步 ${formatDateTime(inboxSource.lastSyncAt)}` : "还没有同步过"}
              </span>
              <Button size="xs" variant="ghost" onClick={onGoToInbox}>
                去收件箱配置
                <ArrowRight className="size-3" />
              </Button>
            </div>
          </div>
        )}
      </section>

      <section className="space-y-2.5 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-muted-foreground" />
          <h3 className="text-[13px] font-semibold">权限与信任</h3>
        </div>
        {trusted ? (
          detail.hostFacets.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {detail.hostFacets.map((facet) => (
                <Badge key={facet} variant="neutral" title={facet}>
                  {formatHostFacet(facet)}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">这个包没有声明宿主能力。</p>
          )
        ) : (
          <p className="text-xs leading-relaxed text-muted-foreground">
            宿主能力：无。第三方扩展不能调用 Jinn 的宿主能力（收件箱、钥匙串、审批等），但它仍以本机代码运行，不是沙箱。
          </p>
        )}
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          发送、提交、发布这类外发动作仍需要你逐次拍板。
        </p>
      </section>

      <section className="space-y-2">
        <h3 className="text-[13px] font-semibold">配置</h3>
        {configPanel ? (
          <>
            {/* Said only where there is a secret to enter: a panel without one has nothing this is about. */}
            {configPanel.fields.some((field) => field.type === "secret") && (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                <KeyRound className="mr-1 inline-block size-3 align-[-2px]" />
                密钥仅存 macOS 钥匙串，不回显明文；已保存的密钥只在输入框旁标「已存钥匙串」。
              </p>
            )}
            <ExtensionConfigPanel panel={configPanel} onUpdated={onConfigUpdated} />
          </>
        ) : (
          <p className="rounded-xl bg-background/80 p-4 text-xs text-muted-foreground">
            {info.enabled ? "这个插件没有可配置项。" : "插件停用时配置面板不加载；启用后可以配置。"}
          </p>
        )}
      </section>

      {(uninstallable || official || local) && (
        <section className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4">
          <h3 className="text-[13px] font-semibold text-destructive">危险区</h3>
          {uninstallable && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium">卸载插件</div>
                <p className="text-[11px] text-muted-foreground">删除安装文件并从插件列表移除；对话和已有配置不受影响。</p>
              </div>
              <DeleteButton
                size="sm"
                label={`卸载 ${displayName}`}
                confirmLabel="确认卸载"
                onConfirm={onUninstall}
              />
            </div>
          )}
          {official && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium">从列表移除</div>
                <p className="text-[11px] text-muted-foreground">随应用提供的包不会被删除；移除后回到「可安装」，可以再装回来。</p>
              </div>
              <DeleteButton
                size="sm"
                label={`移除 ${displayName}`}
                confirmLabel="确认移除"
                onConfirm={onRemove}
              />
            </div>
          )}
          {local && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium">删除本地文件</div>
                <p className="text-[11px] text-muted-foreground">删除 `~/.jinn/extensions` 里的这个文件；不可恢复。只想暂时不用可以停用。</p>
              </div>
              <DeleteButton
                size="sm"
                label={`删除 ${displayName}`}
                confirmLabel="确认删除文件"
                onConfirm={onDeleteLocal}
              />
            </div>
          )}
        </section>
      )}

      {builtin && (
        <p className="text-[11px] text-muted-foreground">
          {info.locked
            ? "Jinn 的安全边界随应用提供：始终启用，不能停用，也不能移除。"
            : "Jinn 核心基础包随应用提供，不能移除；不需要它的工具时停用即可。"}
        </p>
      )}
    </div>
  );
}
