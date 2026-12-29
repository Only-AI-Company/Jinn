import { CheckCircle2, CircleHelp, MessageSquare, RefreshCw, Send, XCircle } from "lucide-react";
import type { ReactElement } from "react";
import type { PartnerConfig } from "@shared/domain";
import { formatResourceRef } from "@shared/resourceRefs";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";
import { formatPartnerCapability, formatPartnerRuntime } from "@/lib/labels";

interface PartnerCardProps {
  readonly partner: PartnerConfig;
  readonly health: { readonly ok: boolean; readonly detail: string; readonly unknown?: boolean } | undefined;
  readonly healthError?: string | null;
  readonly healthChecking?: boolean;
  readonly recentActiveJobCount?: number;
  readonly recentPoolActiveJobCount?: number;
  readonly deletePending?: boolean;
  readonly onRetryHealth: () => void;
  /** Optional explicit deep connection probe (e.g. ACP handshake), never triggered automatically on page load. */
  readonly onTestConnection?: () => void;
  readonly onEdit: () => void;
  readonly onToggle: (checked: boolean) => void;
  readonly onDirectChat: () => void;
  readonly onDelegate: () => void;
  readonly onDelete: () => void;
}

export function PartnerCard({
  partner,
  health,
  healthError,
  healthChecking = false,
  recentActiveJobCount = 0,
  recentPoolActiveJobCount = 0,
  deletePending = false,
  onRetryHealth,
  onTestConnection,
  onEdit,
  onToggle,
  onDirectChat,
  onDelegate,
  onDelete,
}: PartnerCardProps): ReactElement {
  return (
    <div
      data-resource-ref={formatResourceRef({ kind: "partner", target: partner.id })}
      className="flex flex-col justify-between gap-3.5 rounded-2xl bg-surface-recessed/70 p-4"
    >
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <OwlAvatar avatar={partner.avatar} size="md" />
            <span className="text-[14px] font-semibold tracking-tight">{partner.name}</span>
          </div>
          <Switch checked={partner.enabled} aria-label={`启停伙伴 ${partner.name}`} onCheckedChange={onToggle} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="neutral">{formatPartnerRuntime(partner.runtime)}</Badge>
          {health && !health.unknown && !health.ok && (
            <Badge variant="danger">未就绪</Badge>
          )}
          {healthChecking && <Badge variant="neutral">检测中</Badge>}
          {partner.model && (
            <ResourceChip
              ref={formatResourceRef({
                kind: "model",
                target: `${partner.model.provider}/${partner.model.modelId}`,
              })}
            />
          )}
          {partner.readOnlyWorkspace && <Badge variant="accent">要求强制只读</Badge>}
          {partner.resourcePoolId && <Badge variant="neutral">资源池：{partner.resourcePoolId}</Badge>}
          {(partner.capabilities ?? []).map((capability) => <Badge key={capability} variant="neutral">{formatPartnerCapability(capability)}</Badge>)}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{partner.description}</p>
        <p className="text-[11px] text-muted-foreground">
          最近最多 100 条委派记录：此伙伴 {recentActiveJobCount} 项排队或运行中
          {partner.resourcePoolId ? ` · 资源池「${partner.resourcePoolId}」${recentPoolActiveJobCount} 项排队或运行中` : ""}
        </p>
        <div className="flex items-start gap-1.5 text-[11px]">
          {healthChecking ? (
            <RefreshCw className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : health?.unknown || !health ? (
            <CircleHelp className="size-3.5 shrink-0 text-warning" />
          ) : health.ok ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-success" />
          ) : (
            <XCircle className="size-3.5 shrink-0 text-destructive" />
          )}
          <div className="min-w-0">
            <div className="truncate text-muted-foreground">{healthChecking ? "正在检测，不影响伙伴使用其他功能…" : health?.detail ?? "尚未检测"}</div>
            {healthError && <div className="text-warning">检测失败：{healthError}</div>}
          </div>
        </div>
        {((healthError || health?.unknown || (health && !health.ok)) || (partner.enabled && onTestConnection)) && (
          <div className="flex flex-wrap items-center gap-1">
            {(healthError || health?.unknown || (health && !health.ok)) && (
              <Button size="xs" variant="ghost" className="h-6 shrink-0 px-2 text-[11px]" aria-label={`重新检测 ${partner.name} 的健康状态`} disabled={healthChecking} onClick={onRetryHealth}>
                <RefreshCw className="size-3" />
                重试
              </Button>
            )}
            {partner.enabled && onTestConnection && (
              <Button size="xs" variant="ghost" className="h-6 shrink-0 px-2 text-[11px]" aria-label={`测试 ${partner.name} 的 ACP 连接`} disabled={healthChecking} onClick={onTestConnection}>
                <RefreshCw className="size-3" />
                检测连接
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between pt-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="default"
            className="h-7.5 rounded-full px-3 text-xs"
            disabled={!partner.enabled}
            onClick={onDirectChat}
          >
            <MessageSquare className="size-3.5" />
            直接对话
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
            onClick={onEdit}
          >
            编辑
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-7.5 rounded-full px-2.5 text-xs text-muted-foreground hover:bg-background/80 hover:text-foreground"
            disabled={!partner.enabled}
            onClick={onDelegate}
          >
            <Send className="size-3.5" />
            委派任务
          </Button>
        </div>
        <DeleteButton size="sm" label={deletePending ? `正在移除伙伴 ${partner.name}` : `移除伙伴 ${partner.name}`} disabled={deletePending} onConfirm={onDelete} />
      </div>
    </div>
  );
}
