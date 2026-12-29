import { ArrowUpRight, Link2, RefreshCw } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ManagedExtensionInfo, RhythmIntervalMinutes } from "@shared/domain";
import type { InboxConnectField, InboxSourceStatus } from "@shared/hostBridge";
import { formatResourceRef } from "@shared/resourceRefs";
import { RHYTHM_INTERVALS } from "@shared/sourceSchedule";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { getJinnApi } from "@/lib/bridge";
import { formatDateTime } from "@/lib/datetime";
import { formatExtensionDisplayName } from "@/lib/labels";

interface InboxSourceCardProps {
  readonly source: InboxSourceStatus;
  /** The package the source belongs to, as the plugins listing knows it; undefined once removed. */
  readonly extension: ManagedExtensionInfo | undefined;
  readonly onReload: () => Promise<void>;
  readonly onOpenExtension: () => void;
}

const INTERVAL_LABEL: Record<RhythmIntervalMinutes, string> = {
  5: "每 5 分钟",
  15: "每 15 分钟",
  30: "每 30 分钟",
  60: "每小时",
  180: "每 3 小时",
};

const LAST_STATUS_LABEL: Record<string, string> = {
  completed: "成功",
  failed: "失败",
  timeout: "超时",
  skipped: "跳过",
  cancelled: "已停止",
  needs_verification: "待核验",
  needs_user: "待确认",
};

/**
 * Unified Inbox source card.
 * Keeps visual structure identical across every source (header -> sync controls -> footer),
 * never leaks raw npm package IDs, and delegates connection setup to the owning plugin settings
 * unless the source explicitly declares inline connect fields.
 */
export function InboxSourceCard({
  source,
  extension,
  onReload,
  onOpenExtension,
}: InboxSourceCardProps): ReactElement {
  const [syncing, setSyncing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [intervalMinutes, setIntervalMinutes] = useState<RhythmIntervalMinutes>(
    source.schedule?.intervalMinutes ?? 15,
  );
  const [connectingOpen, setConnectingOpen] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [connectValues, setConnectValues] = useState<Record<string, string>>({});
  const [connectError, setConnectError] = useState<string | null>(null);

  useEffect(() => {
    if (source.schedule) setIntervalMinutes(source.schedule.intervalMinutes);
  }, [source.schedule?.intervalMinutes]);

  const available = source.available;
  const enabled = extension?.enabled ?? available;
  const extensionDisplayName = extension ? formatExtensionDisplayName(extension) : source.name;
  const resourceRef = formatResourceRef({ kind: "extension", target: extension?.id ?? source.extensionId });
  const connectFields = source.connectFields;
  const hasInlineConnect = connectFields.length > 0;
  const requiredMissing = connectFields.some((field) => field.required && !connectValues[field.key]?.trim());

  const handleToggle = async (checked: boolean): Promise<void> => {
    const api = getJinnApi();
    if (!api || !extension) return;
    setToggling(true);
    try {
      await api.settings.toggleExtension(extension.id, checked);
      toast.success(checked ? `已启用 ${extensionDisplayName}` : `已停用 ${extensionDisplayName}`);
      await onReload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `切换 ${extensionDisplayName} 失败，请重试；已有配置未改动。`);
    } finally {
      setToggling(false);
    }
  };

  const handleSync = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setSyncing(true);
    try {
      const res = await api.inbox.syncSource(source.id);
      toast.success(res.summary);
      await onReload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `同步 ${source.name} 失败`);
    } finally {
      setSyncing(false);
    }
  };

  const handleSchedule = async (
    nextEnabled: boolean,
    minutes: RhythmIntervalMinutes = intervalMinutes,
    announce = true,
  ): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setScheduleBusy(true);
    try {
      await api.inbox.setSourceSchedule(source.id, { enabled: nextEnabled, intervalMinutes: minutes });
      if (announce) {
        toast.success(nextEnabled ? `已开启自动同步：${INTERVAL_LABEL[minutes]}` : "已关闭自动同步；间隔已保留");
      }
      await onReload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "自动同步没有保存；已有收件箱条目不受影响。");
    } finally {
      setScheduleBusy(false);
    }
  };

  const handleConnect = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setConnectBusy(true);
    try {
      const options = Object.fromEntries(
        connectFields.flatMap((field) => {
          const value = connectValues[field.key]?.trim();
          return value ? [[field.key, value]] : [];
        }),
      );
      const res = await api.inbox.connectSource(source.id, options);
      toast.success(res.message);
      setConnectingOpen(false);
      setConnectValues({});
      setConnectError(null);
      await onReload();
    } catch (err) {
      const message = err instanceof Error ? err.message : "连接失败";
      setConnectError(`${message}。填好的内容还在，可以改正后重试；没有连接任何账号。`);
      toast.error(message);
    } finally {
      setConnectBusy(false);
    }
  };

  const handleDisconnect = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setConfirmingDisconnect(false);
    try {
      const res = await api.inbox.disconnectSource(source.id);
      toast.success(res.message);
      await onReload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `断开 ${source.name} 失败`);
    }
  };

  const pausedByFailures = Boolean(
    source.schedule && source.schedule.consecutiveFailures >= 3 && !source.schedule.enabled,
  );

  return (
    <div
      data-resource-ref={resourceRef}
      className="flex h-full flex-col gap-3 rounded-2xl border border-border/60 bg-surface-recessed/70 p-4"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[14px] font-semibold">{source.name}</span>
            {available ? (
              <Badge variant={source.connected ? "success" : "warning"}>
                {source.connected ? "已连接" : "未连接"}
              </Badge>
            ) : (
              <Badge variant="neutral">{extension ? "已停用" : "不可用"}</Badge>
            )}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {available && source.accountSummary ? source.accountSummary : source.description}
          </p>
        </div>
        <Switch
          checked={enabled}
          disabled={!extension || toggling}
          aria-label={`启停 ${extensionDisplayName}`}
          title={extension ? `启停 ${extensionDisplayName}` : "所属插件未安装"}
          onCheckedChange={(checked) => void handleToggle(checked)}
        />
      </div>

      {/* Sync Controls */}
      {available ? (
        <div className="space-y-2.5 rounded-xl border border-border/70 bg-background/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
              <Switch
                checked={source.schedule?.enabled ?? false}
                disabled={!source.connected || scheduleBusy}
                aria-label={`自动同步 ${source.name}`}
                onCheckedChange={(checked) => void handleSchedule(checked)}
              />
              自动同步
            </label>
            <Select
              value={String(intervalMinutes)}
              disabled={!source.connected || scheduleBusy}
              onValueChange={(value) => {
                const minutes = Number(value) as RhythmIntervalMinutes;
                setIntervalMinutes(minutes);
                void handleSchedule(source.schedule?.enabled ?? false, minutes, false);
              }}
            >
              <SelectTrigger size="sm" aria-label={`${source.name} 的同步间隔`} className="w-[116px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RHYTHM_INTERVALS.map((minutes) => (
                  <SelectItem key={minutes} value={String(minutes)}>
                    {INTERVAL_LABEL[minutes]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {!source.connected && (
            <p className="text-[11px] text-muted-foreground">连接账号后可开启自动同步。</p>
          )}

          {pausedByFailures && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-2.5 py-2 text-[11px] text-destructive">
              <span className="line-clamp-2 flex-1" title={source.schedule?.lastError ?? undefined}>
                已暂停：连续失败 3 次{source.schedule?.lastError ? ` · ${source.schedule.lastError}` : ""}
              </span>
              <Button
                size="xs"
                variant="secondary"
                className="shrink-0"
                disabled={scheduleBusy || !source.connected}
                onClick={() => void handleSchedule(true)}
              >
                恢复
              </Button>
            </div>
          )}

          {(source.schedule || source.syncStatus) && source.connected && (
            <div className="space-y-0.5 text-[11px] text-muted-foreground">
              {source.schedule && (
                <div className="truncate">
                  {source.schedule.enabled && source.schedule.nextRunAt
                    ? `下次 ${formatDateTime(source.schedule.nextRunAt)}`
                    : source.schedule.enabled
                      ? "下次运行待计算"
                      : "自动同步已关闭"}
                  {source.schedule.lastStatus
                    ? ` · 上次${LAST_STATUS_LABEL[source.schedule.lastStatus] ?? source.schedule.lastStatus}`
                    : ""}
                </div>
              )}
              {source.syncStatus && (source.syncStatus.lastAttemptAt || source.syncStatus.lastSuccessAt) && (
                <div className="truncate">
                  {source.syncStatus.lastSuccessAt
                    ? `上次同步 ${formatDateTime(source.syncStatus.lastSuccessAt)} · 新增 ${source.syncStatus.ingested} · 去重 ${source.syncStatus.deduplicated}`
                    : `上次尝试 ${formatDateTime(source.syncStatus.lastAttemptAt ?? "")}`}
                </div>
              )}
              {source.schedule?.lastError && source.schedule.enabled && (
                <div className="line-clamp-2 text-destructive" title={source.schedule.lastError}>
                  {source.schedule.lastError}
                </div>
              )}
              {source.syncStatus?.lastResult === "failed" &&
                source.syncStatus.error &&
                source.syncStatus.error !== source.schedule?.lastError && (
                  <div className="line-clamp-2 text-destructive" title={source.syncStatus.error}>
                    {source.syncStatus.error}
                  </div>
                )}
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-border/60 bg-background/40 p-3 text-[11px] text-muted-foreground">
          {extension
            ? "开启插件后即可同步消息；已有收件箱条目不受影响。"
            : "所属插件未安装，可前往插件设置重新安装。"}
        </div>
      )}

      {source.errorMessage && (
        <div className="rounded-lg border border-destructive/25 bg-destructive/5 px-2.5 py-2 text-[11px] text-destructive">
          {source.errorMessage}
        </div>
      )}

      {/* Optional inline connect form (strictly single-column so labels/inputs never misalign) */}
      {available && connectingOpen && hasInlineConnect && (
        <form
          aria-label={`连接 ${source.name}`}
          className="space-y-2.5 rounded-xl border border-border/70 bg-background/80 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleConnect();
          }}
        >
          <div className="flex flex-col gap-2.5">
            {connectFields.map((field: InboxConnectField) => (
              <div key={field.key} className="flex flex-col gap-1">
                <label htmlFor={`connect-${source.id}-${field.key}`} className="text-xs font-medium text-foreground">
                  {field.label}
                  {field.required && <span className="text-destructive"> *</span>}
                </label>
                {field.secret ? (
                  <PasswordInput
                    id={`connect-${source.id}-${field.key}`}
                    value={connectValues[field.key] ?? ""}
                    onChange={(value) => setConnectValues((cur) => ({ ...cur, [field.key]: value }))}
                    placeholder={field.placeholder}
                  />
                ) : (
                  <Input
                    id={`connect-${source.id}-${field.key}`}
                    size="sm"
                    value={connectValues[field.key] ?? ""}
                    onChange={(event) => setConnectValues((cur) => ({ ...cur, [field.key]: event.target.value }))}
                    placeholder={field.placeholder}
                  />
                )}
              </div>
            ))}
          </div>
          {connectError && (
            <div role="alert" className="text-xs text-destructive">
              {connectError}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button size="xs" variant="ghost" type="button" onClick={() => setConnectingOpen(false)}>
              取消
            </Button>
            <Button size="xs" variant="default" type="submit" disabled={connectBusy || requiredMissing}>
              {connectBusy ? "连接中..." : "连接"}
            </Button>
          </div>
        </form>
      )}

      {/* Uniform Footer pinned to bottom */}
      <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
        <Button size="xs" variant="ghost" className="gap-1 text-muted-foreground" onClick={onOpenExtension}>
          插件设置
          <ArrowUpRight className="size-3" />
        </Button>

        <div className="flex items-center justify-end gap-1.5">
          {available && source.connected && (
            <>
              {confirmingDisconnect ? (
                <>
                  <Button size="xs" variant="destructive" onClick={() => void handleDisconnect()}>
                    确认断开
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setConfirmingDisconnect(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <>
                  <Button size="xs" variant="ghost" onClick={() => setConfirmingDisconnect(true)}>
                    断开
                  </Button>
                  <Button size="xs" variant="secondary" disabled={syncing} onClick={() => void handleSync()}>
                    <RefreshCw className={syncing ? "size-3 animate-spin" : "size-3"} />
                    {syncing ? "同步中..." : "立即同步"}
                  </Button>
                </>
              )}
            </>
          )}

          {available && !source.connected && (
            hasInlineConnect ? (
              <Button
                size="xs"
                variant="default"
                disabled={connectBusy}
                onClick={() => {
                  if (connectingOpen) {
                    setConnectingOpen(false);
                    return;
                  }
                  setConnectError(null);
                  setConnectingOpen(true);
                }}
              >
                <Link2 className="size-3" />
                {connectBusy ? "连接中..." : connectingOpen ? "收起" : "连接账号"}
              </Button>
            ) : (
              <Button size="xs" variant="default" onClick={onOpenExtension}>
                前往插件连接
              </Button>
            )
          )}
        </div>
      </div>
    </div>
  );
}
